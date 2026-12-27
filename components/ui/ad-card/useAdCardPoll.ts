"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Ad } from "../AdCard";
import type { KinematicVector } from "@/lib/security/kinematicsEvaluator";
import { mergeMonotonicMonetizeCacheEntry } from "@/components/Monetize/monetizeCache";

function syncMonetizeClicksCache(userEmail: string, data: any) {
  mergeMonotonicMonetizeCacheEntry(userEmail, {
    clicksCount: data.clicksCount,
    isMonetized: data.isMonetized,
    atwTier: data.atwTier,
  });
}

interface UseAdCardPollParams {
  ad: Ad;
  userEmail: string;
  isBookmarkView: boolean;
  isOwner: boolean;
  isAdSeen: boolean;
  isPlatformPost: boolean;
  ctaProgressCreditedRef: React.MutableRefObject<boolean>;
  onMarkSeen: (ad: Ad) => Promise<boolean>;
  showToast: (msg: string) => void;
}

export function useAdCardPoll({
  ad,
  userEmail,
  isBookmarkView,
  isOwner,
  isAdSeen,
  isPlatformPost,
  ctaProgressCreditedRef,
  onMarkSeen,
  showToast,
}: UseAdCardPollParams) {
  const pollOptions = useMemo<string[]>(() => {
    const raw: unknown = ad.poll_options;
    let list: unknown[] = [];
    if (Array.isArray(raw)) {
      list = raw;
    } else if (typeof raw === "string" && raw.trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) list = parsed;
      } catch {}
    }
    return list
      .map((item) => String(item ?? "").trim())
      .filter((item) => item.length > 0)
      .slice(0, 5);
  }, [ad.poll_options]);

  const parseIncomingCounts = useCallback((rawCounts: unknown, len: number): number[] => {
    let arr: unknown[] = [];
    if (Array.isArray(rawCounts)) {
      arr = rawCounts;
    } else if (typeof rawCounts === "string" && rawCounts.trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(rawCounts);
        if (Array.isArray(parsed)) arr = parsed;
      } catch {}
    }
    return Array.from({ length: len }, (_, idx) => {
      const n = Number(arr[idx] ?? 0);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    });
  }, []);

  const [localPollCounts, setLocalPollCounts] = useState<number[]>(() =>
    parseIncomingCounts(ad.poll_vote_counts, pollOptions.length)
  );
  const [localPollTotal, setLocalPollTotal] = useState<number>(() => {
    const counts = parseIncomingCounts(ad.poll_vote_counts, pollOptions.length);
    const sum = counts.reduce((acc, v) => acc + v, 0);
    return Math.max(sum, Math.max(0, Math.floor(Number(ad.poll_total_votes || 0))));
  });
  const [localUserVote, setLocalUserVote] = useState<number | null>(() =>
    typeof ad.user_poll_vote === "number" && ad.user_poll_vote >= 0 ? ad.user_poll_vote : null
  );
  const [isVotingPoll, setIsVotingPoll] = useState(false);
  const votingInFlightRef = useRef(false);
  const pollIdempotencyRef = useRef<{ sig: string; key: string } | null>(null);

  useEffect(() => {
    const counts = parseIncomingCounts(ad.poll_vote_counts, pollOptions.length);
    const sum = counts.reduce((acc, v) => acc + v, 0);
    const incomingTotal = Math.max(sum, Math.max(0, Math.floor(Number(ad.poll_total_votes || 0))));
    const incomingVote =
      typeof ad.user_poll_vote === "number" && ad.user_poll_vote >= 0 ? ad.user_poll_vote : null;
    setLocalPollCounts((prev) => {
      const prevSum = prev.reduce((a, b) => a + b, 0);
      if (prev.length !== pollOptions.length || incomingTotal >= prevSum) return counts;
      return prev;
    });
    setLocalPollTotal((prev) => Math.max(prev, incomingTotal));
    if (incomingVote !== null) setLocalUserVote(incomingVote);
  }, [
    ad.id,
    ad.poll_vote_counts,
    ad.poll_total_votes,
    ad.user_poll_vote,
    pollOptions.length,
    parseIncomingCounts,
  ]);

  useEffect(() => {
    const counts = parseIncomingCounts(ad.poll_vote_counts, pollOptions.length);
    const sum = counts.reduce((acc, v) => acc + v, 0);
    setLocalPollCounts(counts);
    setLocalPollTotal(Math.max(sum, Math.max(0, Math.floor(Number(ad.poll_total_votes || 0)))));
    setLocalUserVote(
      typeof ad.user_poll_vote === "number" && ad.user_poll_vote >= 0 ? ad.user_poll_vote : null
    );
    votingInFlightRef.current = false;
    pollIdempotencyRef.current = null;
    setIsVotingPoll(false);
  }, [ad.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const hasVotedPoll = localUserVote !== null && localUserVote >= 0;

  const handlePollVote = useCallback(
    async (optionIndex: number, telemetry?: KinematicVector[], isTrusted?: boolean) => {
      if (
        votingInFlightRef.current ||
        isVotingPoll ||
        hasVotedPoll ||
        optionIndex < 0 ||
        optionIndex >= pollOptions.length
      ) {
        return;
      }
      votingInFlightRef.current = true;

      const prevCounts = [...localPollCounts];
      const prevTotal = localPollTotal;
      const prevVote = localUserVote;

      const optimisticCounts = Array.from({ length: pollOptions.length }, (_, idx) =>
        (prevCounts[idx] || 0) + (idx === optionIndex ? 1 : 0)
      );
      const optimisticTotal = Math.max(
        prevTotal + 1,
        optimisticCounts.reduce((acc, v) => acc + v, 0)
      );

      setLocalUserVote(optionIndex);
      setLocalPollCounts(optimisticCounts);
      setLocalPollTotal(optimisticTotal);
      setIsVotingPoll(true);

      if (
        !isBookmarkView &&
        !isOwner &&
        !isAdSeen &&
        !ctaProgressCreditedRef.current &&
        typeof window !== "undefined"
      ) {
        ctaProgressCreditedRef.current = true;
        window.dispatchEvent(new CustomEvent("xea:click-increment", { detail: { delta: 1 } }));
      }

      const intentSig = `${ad.id}|${optionIndex}`;
      if (!pollIdempotencyRef.current || pollIdempotencyRef.current.sig !== intentSig) {
        const freshKey =
          typeof crypto !== "undefined" && crypto.randomUUID
            ? `poll_${crypto.randomUUID()}`
            : `poll_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
        pollIdempotencyRef.current = { sig: intentSig, key: freshKey };
      }
      const idempotencyKey = pollIdempotencyRef.current.key;

      try {
        const res = await fetch("/api/campaigns/poll/vote", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-idempotency-key": idempotencyKey,
          },
          credentials: "same-origin",
          body: JSON.stringify({
            adId: ad.id,
            optionIndex,
            idempotencyKey,
            token: ad.verification_token || (ad as any)._token,
            servedAt: ad.served_at || (ad as any)._served_at,
            source: isBookmarkView ? "bookmark" : "feed",
            isBookmarkView,
            ...(Array.isArray(telemetry) && telemetry.length > 0 ? { telemetry } : {}),
            ...(typeof isTrusted === "boolean" ? { isTrusted } : {}),
          }),
        });

        const data = await res.json().catch(() => null);
        if (!res.ok || !data || data.success === false) {
          if (data?.voteRecorded === true) {
            const savedVote =
              typeof data.optionIndex === "number"
                ? data.optionIndex
                : typeof data.user_poll_vote === "number"
                ? data.user_poll_vote
                : optionIndex;
            const savedCounts = Array.isArray(data.counts)
              ? parseIncomingCounts(data.counts, pollOptions.length)
              : Array.isArray(data.poll_vote_counts)
              ? parseIncomingCounts(data.poll_vote_counts, pollOptions.length)
              : optimisticCounts;
            const savedTotal = Math.max(
              savedCounts.reduce((acc, v) => acc + v, 0),
              typeof data.totalVotes === "number"
                ? data.totalVotes
                : typeof data.poll_total_votes === "number"
                ? data.poll_total_votes
                : optimisticTotal
            );
            setLocalUserVote(savedVote);
            setLocalPollCounts(savedCounts);
            setLocalPollTotal(savedTotal);
            showToast("Your vote was saved, but progress tracking is temporarily unavailable.");
            return;
          }
          setLocalUserVote(prevVote);
          setLocalPollCounts(prevCounts);
          setLocalPollTotal(prevTotal);
          showToast(data?.error || "Could not record poll vote. Try again.");
          return;
        }

        const resolvedVote =
          typeof data.optionIndex === "number"
            ? data.optionIndex
            : typeof data.user_poll_vote === "number"
            ? data.user_poll_vote
            : optionIndex;
        const resolvedCounts = Array.isArray(data.counts)
          ? parseIncomingCounts(data.counts, pollOptions.length)
          : Array.isArray(data.poll_vote_counts)
          ? parseIncomingCounts(data.poll_vote_counts, pollOptions.length)
          : optimisticCounts;
        const resolvedTotal = Math.max(
          resolvedCounts.reduce((acc, v) => acc + v, 0),
          typeof data.totalVotes === "number"
            ? data.totalVotes
            : typeof data.poll_total_votes === "number"
            ? data.poll_total_votes
            : optimisticTotal
        );

        setLocalUserVote(resolvedVote);
        setLocalPollCounts(resolvedCounts);
        setLocalPollTotal(resolvedTotal);

        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("xea:ad-poll-voted", {
              detail: {
                adId: ad.id,
                optionIndex: resolvedVote,
                counts: resolvedCounts,
                totalVotes: resolvedTotal,
              },
            })
          );

          if (!isBookmarkView && typeof data.clicksCount === "number") {
            syncMonetizeClicksCache(userEmail, data);
            window.dispatchEvent(
              new CustomEvent("xea:click-increment", {
                detail: {
                  delta: 0,
                  totalClicks: data.clicksCount,
                  isMonetized: data.isMonetized,
                  atwTier: data.atwTier,
                },
              })
            );
          }

          window.dispatchEvent(
            new CustomEvent("xea:ad-metrics-updated", {
              detail: {
                adId: ad.id,
                clickType: "poll",
                ...(!isBookmarkView && typeof data.impressionCount === "number"
                  ? { impressionCount: data.impressionCount }
                  : {}),
              },
            })
          );
        }

        if (!isBookmarkView && isPlatformPost && !isAdSeen) {
          onMarkSeen(ad).catch(() => {});
        }
      } catch {
        setLocalUserVote(prevVote);
        setLocalPollCounts(prevCounts);
        setLocalPollTotal(prevTotal);
        showToast("Something went wrong, please try again.");
      } finally {
        votingInFlightRef.current = false;
        setIsVotingPoll(false);
      }
    },
    [
      isVotingPoll,
      hasVotedPoll,
      pollOptions.length,
      localPollCounts,
      localPollTotal,
      localUserVote,
      isOwner,
      isAdSeen,
      ad,
      parseIncomingCounts,
      userEmail,
      isPlatformPost,
      isBookmarkView,
      ctaProgressCreditedRef,
      onMarkSeen,
      showToast,
    ]
  );

  return {
    pollOptions,
    localPollCounts,
    localPollTotal,
    localUserVote,
    isVotingPoll,
    hasVotedPoll,
    handlePollVote,
  };
}

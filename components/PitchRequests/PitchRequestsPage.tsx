"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ChevronDown, ChevronUp, X } from "lucide-react";
import Avatar from "@/components/ui/Avatar";
import VerifiedBadge from "@/components/ui/VerifiedBadge";
import type { AdvertiserPitchRequestRow } from "@/lib/bookmarks/pitchService";
import {
  MAX_PITCH_MESSAGE_LENGTH,
  PITCH_COACHING_HINT,
  PITCH_TEMPLATE_TEXT,
  validatePitchMessage,
} from "@/lib/bookmarks/pitchValidation";
import { useInlineTranslation } from "@/components/ui/useInlineTranslation";
import PitchOptionsMenu from "@/components/ui/PitchOptionsMenu";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./PitchRequestsPage.module.css";

function SentPitchMessage({
  adId,
  message,
  pitchedAt,
}: {
  adId: string;
  message: string;
  pitchedAt?: string | null;
}) {
  const { language, languageMeta, t } = useI18n();
  const translation = useInlineTranslation({
    sourceText: message,
    scope: "pitch_message",
  });
  const text = translation.activeTranslation?.text || message;
  const dir = translation.activeTranslation?.dir || "auto";

  return (
    <div className={styles.sentBox}>
      <div className={styles.sentHeaderRow}>
        <p className={styles.sentBody} dir={dir}>
          {text}
        </p>
        <div className={styles.sentMenuSlot}>
          <PitchOptionsMenu
            adId={adId}
            allowReport={false}
            onTranslate={() => void translation.toggleTranslate()}
            isTranslated={Boolean(translation.activeTranslation)}
            isTranslating={translation.isTranslating}
            translateLanguageLabel={language !== "en" ? languageMeta.name : undefined}
          />
        </div>
      </div>
      <div className={styles.sentFooter}>
        <span className={styles.sentNote}>
          {t("campaigns.sent", "Sent")} {formatShortDate(pitchedAt)} · Cannot be unsent or sent again
        </span>
      </div>
      {translation.notice && <p className={styles.sentTranslateNotice}>{translation.notice}</p>}
    </div>
  );
}

interface PitchRequestsPageProps {
  adId: string;
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

export default function PitchRequestsPage({ adId }: PitchRequestsPageProps) {
  const [items, setItems] = useState<AdvertiserPitchRequestRow[]>([]);
  const [adTitle, setAdTitle] = useState("Campaign");
  const [bookmarkCount, setBookmarkCount] = useState(0);
  const [pitchRequestCount, setPitchRequestCount] = useState(0);
  const [pendingPitchCount, setPendingPitchCount] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selectedBuyer, setSelectedBuyer] = useState<AdvertiserPitchRequestRow["buyer"] | null>(
    null
  );

  const loadPage = useCallback(
    async (cursor?: string | null) => {
      if (!adId) {
        setErrorMsg("Missing campaign reference.");
        setLoading(false);
        return;
      }
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);
      try {
        const qs = new URLSearchParams({ adId, limit: "30" });
        if (cursor) qs.set("cursor", cursor);
        const res = await fetch(`/api/bookmarks/pitch?${qs.toString()}`, {
          cache: "no-store",
          credentials: "same-origin",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.success === false) {
          throw new Error(data?.error || "Unable to load pitch requests.");
        }
        const rows = Array.isArray(data.items) ? (data.items as AdvertiserPitchRequestRow[]) : [];
        setAdTitle(String(data.adTitle || "Campaign"));
        setBookmarkCount(Math.max(0, Number(data.bookmarkCount || 0)));
        setPitchRequestCount(Math.max(0, Number(data.pitchRequestCount || 0)));
        setPendingPitchCount(Math.max(0, Number(data.pendingPitchCount || 0)));
        setNextCursor(typeof data.nextCursor === "string" ? data.nextCursor : null);
        setHasMore(Boolean(data.hasMore));
        setItems((prev) => {
          if (!cursor) return rows;
          const seen = new Set(prev.map((p) => p.id));
          return [...prev, ...rows.filter((r) => !seen.has(r.id))];
        });
      } catch (err: any) {
        setErrorMsg(err?.message || "Unable to load pitch requests.");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [adId]
  );

  useEffect(() => {
    void loadPage(null);
  }, [loadPage]);

  const handleSendPitch = async (row: AdvertiserPitchRequestRow) => {
    const raw = drafts[row.id] || "";
    const validation = validatePitchMessage(raw);
    if (!validation.valid) {
      setErrorMsg(validation.error || "Please enter a valid pitch.");
      return;
    }
    setBusyId(row.id);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/bookmarks/pitch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          action: "send",
          requestId: row.id,
          message: validation.sanitized,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        setErrorMsg(data?.error || "Unable to send pitch.");
        return;
      }
      setItems((prev) =>
        prev.map((item) =>
          item.id === row.id
            ? {
                ...item,
                status: "pitched",
                pitchMessage: data?.request?.pitchMessage || validation.sanitized,
                pitchedAt: data?.request?.pitchedAt || new Date().toISOString(),
              }
            : item
        )
      );
      setDrafts((prev) => ({ ...prev, [row.id]: "" }));
      setPendingPitchCount((prev) => Math.max(0, prev - 1));
      setFeedback(`Pitch sent to ${row.buyer.displayName}.`);
    } catch {
      setErrorMsg("Network error while sending pitch.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className={styles.page}>
      <div className={styles.inner}>
        <header className={styles.header}>
          <Link href="/myads" className={styles.backLink} aria-label="Back to My Ads">
            <ArrowLeft size={18} />
          </Link>
          <div className={styles.headerMeta}>
            <h1 className={styles.title}>Pitch request</h1>
            <p className={styles.subtitle}>{adTitle}</p>
          </div>
        </header>

        <div className={styles.statsRow}>
          <div className={styles.statGroup}>
            <div>
              <span className={styles.statNumber}>{pitchRequestCount.toLocaleString()}</span>
              <span className={styles.statLabel}>pitch requests</span>
            </div>
            <div>
              <span className={styles.statNumber}>{bookmarkCount.toLocaleString()}</span>
              <span className={styles.statLabel}>bookmarks</span>
            </div>
            <div>
              <span
                className={`${styles.statNumber} ${
                  pendingPitchCount > 0 ? styles.statNumberPending : ""
                }`}
              >
                {pendingPitchCount.toLocaleString()}
              </span>
              <span className={styles.statLabel}>awaiting reply</span>
            </div>
          </div>
        </div>

        <p className={styles.privacyNote}>
          Buyers who clicked Pitch appear below so you can send one tailored offer (up to 500
          characters). Once sent, a pitch cannot be unsent or sent again, and the buyer is notified
          immediately. Good luck.
        </p>

        {feedback && <div className={styles.feedbackBar} role="status">{feedback}</div>}
        {errorMsg && <div className={styles.errorBar} role="alert">{errorMsg}</div>}

        {loading ? (
          <div className={styles.emptyState}>Loading pitch requests...</div>
        ) : items.length === 0 ? (
          <div className={styles.emptyState}>
            No pitch requests yet. When viewers tap Pitch inside Bookmarks, they will appear here.
          </div>
        ) : (
          <div className={styles.list}>
            {items.map((row) => {
              const isExpanded = expandedId === row.id;
              const draft = drafts[row.id] || "";
              const isBusy = busyId === row.id;
              const statusLabel = row.status === "pitched" ? "Sent" : "Awaiting pitch";

              return (
                <section key={row.id} className={styles.row}>
                  <div className={styles.rowHeader}>
                    <Avatar
                      src={row.buyer.avatarUrl || null}
                      name={row.buyer.displayName}
                      size={36}
                      shape="circle"
                      gender={row.buyer.gender || null}
                    />
                    <div className={styles.rowIdentity}>
                      <div className={styles.nameLine}>
                        <button
                          type="button"
                          className={styles.buyerNameBtn}
                          onClick={() => setSelectedBuyer(row.buyer)}
                        >
                          {row.buyer.displayName}
                        </button>
                        {row.buyer.isMonetized && <VerifiedBadge size={14} />}
                        {row.buyer.handle &&
                          row.buyer.handle.toLowerCase() !==
                            row.buyer.displayName.toLowerCase() && (
                            <span className={styles.buyerHandle}>@{row.buyer.handle}</span>
                          )}
                      </div>
                      <span className={styles.rowMeta}>
                        Requested {formatShortDate(row.requestedAt)}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={styles.rowMainBtn}
                      onClick={() => setExpandedId(isExpanded ? null : row.id)}
                      aria-expanded={isExpanded}
                    >
                      <span
                        className={`${styles.statusTag} ${
                          row.status === "pitched" ? styles.statusTagPitched : ""
                        }`}
                      >
                        {statusLabel}
                      </span>
                      {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                    </button>
                  </div>

                  {isExpanded && row.status === "pending" && (
                    <div className={styles.composer}>
                      <div className={styles.coachingRow}>
                        <p className={styles.coachingHint}>{PITCH_COACHING_HINT}</p>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setDrafts((prev) => ({ ...prev, [row.id]: PITCH_TEMPLATE_TEXT }));
                            if (errorMsg) setErrorMsg(null);
                          }}
                          className={styles.templateBtn}
                        >
                          Use starter pitch
                        </button>
                      </div>
                      <textarea
                        rows={4}
                        maxLength={MAX_PITCH_MESSAGE_LENGTH}
                        value={draft}
                        disabled={isBusy}
                        onChange={(e) => {
                          setDrafts((prev) => ({ ...prev, [row.id]: e.target.value }));
                          if (errorMsg) setErrorMsg(null);
                        }}
                        placeholder="Share your offer and invite them to send a WhatsApp message or call..."
                        className={styles.textarea}
                      />
                      <div className={styles.composerFooter}>
                        <span className={styles.charHint}>
                          {draft.trim().length}/{MAX_PITCH_MESSAGE_LENGTH}
                        </span>
                        <button
                          type="button"
                          disabled={isBusy || !draft.trim()}
                          onClick={() => void handleSendPitch(row)}
                          className={styles.sendBtn}
                        >
                          <span>{isBusy ? "Sending..." : "Send Pitch"}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {isExpanded && row.status === "pitched" && (
                    <SentPitchMessage
                      adId={adId}
                      message={row.pitchMessage || ""}
                      pitchedAt={row.pitchedAt}
                    />
                  )}
                </section>
              );
            })}
          </div>
        )}

        {hasMore && nextCursor && (
          <div className={styles.loadMoreWrap}>
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void loadPage(nextCursor)}
              className={styles.loadMoreBtn}
            >
              {loadingMore ? "Loading..." : "Load more"}
            </button>
          </div>
        )}
      </div>

      {selectedBuyer && (
        <div
          className={styles.infoBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label="Member public info"
          onClick={() => setSelectedBuyer(null)}
        >
          <div className={styles.infoSheet} onClick={(e) => e.stopPropagation()}>
            <div className={styles.infoHeader}>
              <div className={styles.infoProfileRow}>
                <Avatar
                  src={selectedBuyer.avatarUrl || null}
                  name={selectedBuyer.displayName}
                  size={44}
                  shape="circle"
                  gender={selectedBuyer.gender || null}
                />
                <div>
                  <div className={styles.nameLine}>
                    <strong>{selectedBuyer.displayName}</strong>
                    {selectedBuyer.isMonetized && <VerifiedBadge size={14} />}
                  </div>
                  {selectedBuyer.handle && (
                    <div className={styles.buyerHandle}>@{selectedBuyer.handle}</div>
                  )}
                </div>
              </div>
              <button
                type="button"
                className={styles.infoCloseBtn}
                onClick={() => setSelectedBuyer(null)}
                aria-label="Close member info"
              >
                <X size={18} />
              </button>
            </div>
            {selectedBuyer.bio && <p className={styles.infoBio}>{selectedBuyer.bio}</p>}
            <dl className={styles.infoList}>
              {selectedBuyer.location && (
                <div className={styles.infoListRow}>
                  <dt className={styles.infoListLabel}>Location</dt>
                  <dd className={styles.infoListValue}>{selectedBuyer.location}</dd>
                </div>
              )}
              {selectedBuyer.country && (
                <div className={styles.infoListRow}>
                  <dt className={styles.infoListLabel}>Country</dt>
                  <dd className={styles.infoListValue}>{selectedBuyer.country}</dd>
                </div>
              )}
              <div className={styles.infoListRow}>
                <dt className={styles.infoListLabel}>Monetized</dt>
                <dd className={styles.infoListValue}>
                  {selectedBuyer.isMonetized ? "Verified" : "Standard member"}
                </dd>
              </div>
              {selectedBuyer.createdAt && (
                <div className={styles.infoListRow}>
                  <dt className={styles.infoListLabel}>Joined</dt>
                  <dd className={styles.infoListValue}>{formatShortDate(selectedBuyer.createdAt)}</dd>
                </div>
              )}
            </dl>
          </div>
        </div>
      )}
    </div>
  );
}

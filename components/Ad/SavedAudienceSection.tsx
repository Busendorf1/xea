"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Trash2, Users } from "lucide-react";
import {
  AD_CATEGORY_FILTER_OPTIONS,
  AUDIENCE_FLAG,
  CTA_CHANNEL_BIT,
  CTA_CHANNEL_OPTIONS,
  MAX_SAVED_AUDIENCE_COUNT,
  MAX_SAVED_FREQUENCY_CAP,
  SAVED_AUDIENCE_PRESETS,
  type SavedAudienceCountResult,
  type SavedAudienceSpec,
  type SavedAudienceSummary,
  buildSavedAudienceFilterKey,
  createDefaultSavedAudienceSpec,
  emptySavedAudienceSummary,
  formatSavedAudienceLabel,
  resolveSummaryFastPathCount,
} from "@/lib/ads/savedAudience";
import styles from "./SavedAudienceSection.module.css";

interface SavedAudienceSectionProps {
  value: SavedAudienceSpec | null | undefined;
  onChange: (next: SavedAudienceSpec | null) => void;
  /** When true, preserves an already-published campaign's stored retargetSpec even if audience was cleared/hidden. */
  isEditingActive?: boolean;
  /** Notifies parent when the Saved Audience card becomes visible or hidden. */
  onVisibilityChange?: (visible: boolean) => void;
}

const RECENCY_OPTIONS: ReadonlyArray<{ value: number | null; label: string }> = [
  { value: null, label: "All time" },
  { value: 7, label: "7d" },
  { value: 30, label: "30d" },
  { value: 90, label: "90d" },
];

const MIN_VIEW_OPTIONS: readonly number[] = [1, 2, 3, 5];
const FREQ_PRESETS: readonly number[] = [1, 2, 3, 5];
const PEOPLE_PRESETS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 50, label: "50" },
  { value: 100, label: "100" },
  { value: 500, label: "500" },
  { value: 1000, label: "1K" },
];

function fmtCount(count: number, capped = false): string {
  const safe = Math.max(0, Math.floor(Number(count) || 0));
  return `${safe.toLocaleString()}${capped ? "+" : ""}`;
}

export default function SavedAudienceSection({
  value,
  onChange,
  isEditingActive = false,
  onVisibilityChange,
}: SavedAudienceSectionProps) {
  const [summary, setSummary] = useState<SavedAudienceSummary>(() => emptySavedAudienceSummary());
  const [summaryLoaded, setSummaryLoaded] = useState(false);
  const [summarySettled, setSummarySettled] = useState(false);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [available, setAvailable] = useState(true);
  const [matchCount, setMatchCount] = useState<SavedAudienceCountResult>({
    count: 0,
    isEstimate: false,
    capped: false,
  });
  const [counting, setCounting] = useState(false);
  const [countDraft, setCountDraft] = useState<string>(() => String(value?.targetCount ?? 100));
  const [freqDraft, setFreqDraft] = useState<string>(() => String(value?.savedFrequencyCap ?? 2));
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);

  const isEnabled = Boolean(value);
  const shouldHideSection =
    !summaryLoaded ||
    !available ||
    summary.hidden === true ||
    summary.hasCompletedAd === false ||
    summary.totalCount <= 0;

  useEffect(() => {
    if (value?.targetCount !== undefined && value?.targetCount !== null) {
      setCountDraft(String(value.targetCount));
    }
  }, [value?.targetCount]);

  useEffect(() => {
    if (value?.savedFrequencyCap !== undefined && value?.savedFrequencyCap !== null) {
      setFreqDraft(String(value.savedFrequencyCap));
    }
  }, [value?.savedFrequencyCap]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setSummaryLoading(true);
    fetch("/api/campaigns/saved-audience", {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json().catch(() => null);
      })
      .then((json) => {
        if (!active || !json) return;
        setAvailable(json.available !== false);
        if (json.summary) setSummary(json.summary);
        setSummaryLoaded(true);
      })
      .catch(() => {})
      .finally(() => {
        if (!active) return;
        setSummaryLoading(false);
        setSummarySettled(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const filterKey = useMemo(
    () => (value ? buildSavedAudienceFilterKey(value) : ""),
    [value]
  );

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onVisibilityChangeRef = useRef(onVisibilityChange);
  onVisibilityChangeRef.current = onVisibilityChange;

  useEffect(() => {
    onVisibilityChangeRef.current?.(!shouldHideSection);
  }, [shouldHideSection]);

  useEffect(() => {
    if (!summaryLoaded || !available || !value || isEditingActive) return;
    if (summary.hidden === true || summary.hasCompletedAd === false || summary.totalCount <= 0) {
      onChangeRef.current(null);
    }
  }, [summaryLoaded, available, summary.hidden, summary.hasCompletedAd, summary.totalCount, value, isEditingActive]);

  useEffect(() => {
    if (!value) return;
    if (!summarySettled && !summaryLoaded) {
      setCounting(true);
      return;
    }
    if (shouldHideSection) {
      setMatchCount({ count: 0, isEstimate: false, capped: false });
      setCounting(false);
      return;
    }
    const fast = summaryLoaded ? resolveSummaryFastPathCount(value, summary) : null;
    if (fast !== null) {
      setMatchCount({ count: fast, isEstimate: false, capped: false });
      setCounting(false);
      return;
    }

    const controller = new AbortController();
    setCounting(true);
    const timer = window.setTimeout(() => {
      fetch("/api/campaigns/saved-audience", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        signal: controller.signal,
        body: JSON.stringify({
          includeMask: value.includeMask,
          anyMask: value.anyMask,
          excludeMask: value.excludeMask,
          ctaMask: value.ctaMask,
          categoryMask: value.categoryMask,
          recencyDays: value.recencyDays,
          minViews: value.minViews,
        }),
      })
        .then(async (res) => (res.ok ? res.json().catch(() => null) : null))
        .then((json) => {
          if (!json) return;
          setAvailable(json.available !== false);
          setMatchCount({
            count: Math.max(0, Math.floor(Number(json.count || 0) || 0)),
            isEstimate: Boolean(json.isEstimate),
            capped: Boolean(json.capped),
          });
        })
        .catch(() => {})
        .finally(() => setCounting(false));
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [value, filterKey, summary, summaryLoaded, summarySettled, shouldHideSection]);

  const activePresetId = useMemo(() => {
    if (!value) return "all";
    const found = SAVED_AUDIENCE_PRESETS.find(
      (p) => p.includeMask === value.includeMask && p.excludeMask === value.excludeMask
    );
    return found ? found.id : "";
  }, [value]);

  const patch = (partial: Partial<SavedAudienceSpec>) => {
    if (!value) return;
    onChange({ ...value, ...partial });
  };

  const toggleCtaBit = (bit: number) => {
    if (!value) return;
    const nextCtaMask = value.ctaMask ^ bit;
    const addingCta = (nextCtaMask & bit) !== 0;
    const isShareBit = bit === CTA_CHANNEL_BIT.share;
    const nextExclude =
      addingCta && !isShareBit && (value.excludeMask & AUDIENCE_FLAG.CLICKED_CTA) !== 0
        ? value.excludeMask & ~AUDIENCE_FLAG.CLICKED_CTA
        : value.excludeMask;
    patch({ ctaMask: nextCtaMask, excludeMask: nextExclude });
  };

  const toggleCategoryBit = (bit: number) => {
    if (!value) return;
    patch({ categoryMask: value.categoryMask ^ bit });
  };

  const badgeText = value
    ? formatSavedAudienceLabel(value)
    : summaryLoaded
    ? `${fmtCount(summary.totalCount)} saved`
    : summaryLoading
    ? "Loading..."
    : "Retarget";

  const hasExtraFilters = Boolean(
    value && (value.ctaMask > 0 || value.categoryMask > 0 || value.recencyDays !== null || value.minViews > 1)
  );

  const handleConfirmClear = async () => {
    if (clearing) return;
    setClearError(null);
    setClearing(true);
    try {
      const res = await fetch("/api/campaigns/saved-audience", {
        method: "DELETE",
        credentials: "same-origin",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success !== true) {
        setClearError(
          typeof json?.error === "string" && json.error
            ? json.error
            : "Unable to clear saved audience right now. Please try again."
        );
        return;
      }
      onChange(null);
      setConfirmClearOpen(false);
      setSummary({
        ...emptySavedAudienceSummary(),
        hidden: true,
        hasCompletedAd: false,
        clearedAt: typeof json.clearedAt === "string" ? json.clearedAt : new Date().toISOString(),
        audienceVersion: Number(json.audienceVersion || 2),
      });
      setMatchCount({ count: 0, isEstimate: false, capped: false });
    } catch {
      setClearError("Connection error. Please try again.");
    } finally {
      setClearing(false);
    }
  };

  if (shouldHideSection) {
    if (isEditingActive && value) {
      return (
        <div className={styles.card}>
          <div className={styles.header}>
            <div className={styles.titleRow}>
              <Users size={15} className={styles.icon} aria-hidden="true" />
              <span className={styles.title}>Saved Audience</span>
              <span className={styles.badge}>{formatSavedAudienceLabel(value)}</span>
            </div>
            <div className={styles.headerActions}>
              <button
                type="button"
                className={`${styles.toggleBtn} ${styles.toggleBtnActive}`}
                onClick={() => onChange(null)}
              >
                Remove
              </button>
            </div>
          </div>
          {value.autoBroaden === false && (
            <div className={styles.body}>
              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={false}
                  onChange={(e) => patch({ autoBroaden: e.target.checked })}
                />
                <span className={styles.checkLabel}>
                  Agree to auto-broaden for offline or removed accounts
                </span>
              </label>
              <p className={styles.requiredNote} role="alert">
                Required to use Saved Audience.
              </p>
            </div>
          )}
        </div>
      );
    }
    return null;
  }

  return (
    <div className={styles.card}>
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <Users size={15} className={styles.icon} aria-hidden="true" />
          <span className={styles.title}>Saved Audience</span>
          <span className={styles.badge}>{badgeText}</span>
        </div>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.clearBtn}
            onClick={() => {
              setClearError(null);
              setConfirmClearOpen(true);
            }}
            title="Clear saved audience for a fresh start"
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>Clear</span>
          </button>
          <button
            type="button"
            className={`${styles.toggleBtn} ${isEnabled ? styles.toggleBtnActive : ""}`}
            onClick={() => {
              if (isEnabled) {
                onChange(null);
              } else {
                onChange(createDefaultSavedAudienceSpec("all_plus_new"));
              }
            }}
          >
            {isEnabled ? "Remove" : "Add"}
          </button>
        </div>
      </div>

      {value && (
        <div className={styles.body}>
          {!available && (
            <div className={styles.notice}>Saved audience syncing soon.</div>
          )}

          <div className={styles.chipGrid} role="group" aria-label="Audience filter">
            {SAVED_AUDIENCE_PRESETS.map((preset) => {
              const active = activePresetId === preset.id;
              const presetCount = Number(summary[preset.summaryKey] ?? 0);
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`${styles.chip} ${active ? styles.chipActive : ""}`}
                  onClick={() =>
                    patch({
                      includeMask: preset.includeMask,
                      anyMask: 0,
                      excludeMask: preset.excludeMask,
                      ...(preset.excludeMask & AUDIENCE_FLAG.CLICKED_CTA ? { ctaMask: 0 } : {}),
                    })
                  }
                >
                  <span>{preset.label}</span>
                  {summaryLoaded && (
                    <span className={styles.chipCount}>{fmtCount(presetCount)}</span>
                  )}
                </button>
              );
            })}
          </div>

          <details className={styles.moreFilters} open={hasExtraFilters}>
            <summary className={styles.moreSummary}>
              More filters{hasExtraFilters ? " · Active" : ""}
            </summary>
            <div className={styles.moreBody}>
              <div className={styles.subGroup}>
                <span className={styles.subLabel}>CTA channel</span>
                <div className={styles.chipGrid}>
                  {CTA_CHANNEL_OPTIONS.map((ch) => {
                    const active = (value.ctaMask & ch.bit) !== 0;
                    return (
                      <button
                        key={ch.key}
                        type="button"
                        className={`${styles.chip} ${styles.chipSm} ${active ? styles.chipActive : ""}`}
                        onClick={() => toggleCtaBit(ch.bit)}
                      >
                        {ch.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className={styles.subGroup}>
                <span className={styles.subLabel}>Category</span>
                <div className={styles.chipGrid}>
                  {AD_CATEGORY_FILTER_OPTIONS.map((cat) => {
                    const active = (value.categoryMask & cat.bit) !== 0;
                    return (
                      <button
                        key={cat.key}
                        type="button"
                        className={`${styles.chip} ${styles.chipSm} ${active ? styles.chipActive : ""}`}
                        onClick={() => toggleCategoryBit(cat.bit)}
                      >
                        {cat.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className={styles.inlineRow}>
                <div className={styles.subGroup}>
                  <span className={styles.subLabel}>Recency</span>
                  <div className={styles.pillRow}>
                    {RECENCY_OPTIONS.map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        className={`${styles.chip} ${styles.chipSm} ${value.recencyDays === opt.value ? styles.chipActive : ""}`}
                        onClick={() => patch({ recencyDays: opt.value })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={styles.subGroup}>
                  <span className={styles.subLabel}>Min views</span>
                  <div className={styles.pillRow}>
                    {MIN_VIEW_OPTIONS.map((mv) => (
                      <button
                        key={mv}
                        type="button"
                        className={`${styles.chip} ${styles.chipSm} ${value.minViews === mv ? styles.chipActive : ""}`}
                        onClick={() => patch({ minViews: mv })}
                      >
                        {mv}+
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </details>

          <div className={styles.countBar} role="status" aria-live="polite">
            <span className={styles.countLabel}>Matching</span>
            <span className={styles.countValue}>
              {counting ? "..." : fmtCount(matchCount.count, matchCount.capped)}
            </span>
          </div>

          <div className={styles.modeRow} role="group" aria-label="Target mode">
            {(
              [
                { id: "all", label: "All" },
                { id: "all_plus_new", label: "All + New" },
                { id: "custom", label: "Custom #" },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                className={`${styles.modeBtn} ${value.mode === m.id ? styles.modeBtnActive : ""}`}
                onClick={() =>
                  patch({
                    mode: m.id,
                    includeNew:
                      m.id === "all_plus_new"
                        ? true
                        : m.id === "all"
                        ? false
                        : value.mode === "custom"
                        ? value.includeNew
                        : false,
                    targetCount:
                      m.id === "custom"
                        ? Math.max(
                            1,
                            value.targetCount ||
                              Math.min(matchCount.count || 100, MAX_SAVED_AUDIENCE_COUNT)
                          )
                        : null,
                  })
                }
              >
                {m.label}
              </button>
            ))}
          </div>

          <div className={styles.controlsPanel}>
            <div
              className={`${styles.controlsGrid} ${
                value.mode === "custom" ? styles.controlsGridTwo : ""
              }`}
            >
              {value.mode === "custom" && (
                <div className={styles.field}>
                  <div className={styles.fieldHeader}>
                    <label htmlFor="saved-aud-count" className={styles.subLabel}>
                      People
                    </label>
                    <span className={styles.fieldUnit}>max saved</span>
                  </div>
                  <input
                    id="saved-aud-count"
                    type="number"
                    min={1}
                    max={MAX_SAVED_AUDIENCE_COUNT}
                    className={styles.numInput}
                    value={countDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setCountDraft(raw);
                      if (raw.trim() === "") return;
                      const n = Math.floor(Number(raw));
                      if (Number.isFinite(n) && n >= 1) {
                        patch({ targetCount: Math.min(MAX_SAVED_AUDIENCE_COUNT, n) });
                      }
                    }}
                    onBlur={() => {
                      const n = Math.floor(Number(countDraft));
                      const clamped =
                        Number.isFinite(n) && n >= 1 ? Math.min(MAX_SAVED_AUDIENCE_COUNT, n) : 1;
                      setCountDraft(String(clamped));
                      if (clamped !== value.targetCount) patch({ targetCount: clamped });
                    }}
                  />
                  <div className={styles.pillRow}>
                    {PEOPLE_PRESETS.map((p) => (
                      <button
                        key={p.value}
                        type="button"
                        className={`${styles.chip} ${styles.chipSm} ${value.targetCount === p.value ? styles.chipActive : ""}`}
                        onClick={() => {
                          setCountDraft(String(p.value));
                          patch({ targetCount: p.value });
                        }}
                      >
                        {p.label}
                      </button>
                    ))}
                    {summaryLoaded && !counting && !matchCount.capped && matchCount.count > 0 && (
                      <button
                        type="button"
                        className={`${styles.chip} ${styles.chipSm} ${value.targetCount === matchCount.count ? styles.chipActive : ""}`}
                        onClick={() => {
                          const clamped = Math.min(MAX_SAVED_AUDIENCE_COUNT, matchCount.count);
                          setCountDraft(String(clamped));
                          patch({ targetCount: clamped });
                        }}
                      >
                        All ({fmtCount(matchCount.count)})
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className={styles.field}>
                <div className={styles.fieldHeader}>
                  <label htmlFor="saved-aud-freq" className={styles.subLabel}>
                    Frequency
                  </label>
                  <span className={styles.fieldUnit}>per viewer</span>
                </div>
                <input
                  id="saved-aud-freq"
                  type="number"
                  min={1}
                  max={MAX_SAVED_FREQUENCY_CAP}
                  className={styles.numInput}
                  value={freqDraft}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setFreqDraft(raw);
                    if (raw.trim() === "") return;
                    const n = Math.floor(Number(raw));
                    if (Number.isFinite(n) && n >= 1) {
                      patch({ savedFrequencyCap: Math.min(MAX_SAVED_FREQUENCY_CAP, n) });
                    }
                  }}
                  onBlur={() => {
                    const n = Math.floor(Number(freqDraft));
                    const clamped =
                      Number.isFinite(n) && n >= 1 ? Math.min(MAX_SAVED_FREQUENCY_CAP, n) : 1;
                    setFreqDraft(String(clamped));
                    if (clamped !== value.savedFrequencyCap) patch({ savedFrequencyCap: clamped });
                  }}
                />
                <div className={styles.pillRow}>
                  {FREQ_PRESETS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={`${styles.chip} ${styles.chipSm} ${value.savedFrequencyCap === p ? styles.chipActive : ""}`}
                      onClick={() => {
                        setFreqDraft(String(p));
                        patch({ savedFrequencyCap: p });
                      }}
                    >
                      {p}x
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {value.mode === "custom" &&
              summaryLoaded &&
              !counting &&
              !matchCount.capped &&
              (value.targetCount ?? 0) > matchCount.count && (
                <p className={styles.note}>
                  {value.autoBroaden !== false
                    ? "Exceeds matches; extra slots auto-broaden."
                    : "Exceeds matches; waits for saved matches."}
                </p>
              )}
          </div>

          <div className={styles.checkList}>
            {value.mode === "custom" && (
              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={value.includeNew}
                  onChange={(e) => patch({ includeNew: e.target.checked })}
                />
                <span className={styles.checkLabel}>Also reach new targets</span>
              </label>
            )}

            <label className={styles.checkRow}>
              <input
                type="checkbox"
                className={styles.checkbox}
                checked={value.autoBroaden !== false}
                onChange={(e) => patch({ autoBroaden: e.target.checked })}
              />
              <span className={styles.checkLabel}>
                Agree to auto-broaden for offline or removed accounts
              </span>
            </label>

            {value.autoBroaden === false && (
              <p className={styles.requiredNote} role="alert">
                Required to use Saved Audience.
              </p>
            )}
          </div>
        </div>
      )}

      {confirmClearOpen && (
        <div
          className={styles.confirmOverlay}
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-audience-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !clearing) setConfirmClearOpen(false);
          }}
        >
          <div className={styles.confirmDialog}>
            <h4 id="clear-audience-title" className={styles.confirmTitle}>
              Clear Saved Audience?
            </h4>
            <p className={styles.confirmBody}>
              This resets your saved audience ({fmtCount(summary.totalCount)}) so you can start
              fresh. Saved Audience will disappear and reappear automatically after you complete a
              new ad. Active campaigns are not paused.
            </p>
            {clearError && (
              <p className={styles.confirmError} role="alert">
                {clearError}
              </p>
            )}
            <div className={styles.confirmActions}>
              <button
                type="button"
                className={styles.confirmCancelBtn}
                disabled={clearing}
                onClick={() => setConfirmClearOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.confirmDangerBtn}
                disabled={clearing}
                onClick={() => void handleConfirmClear()}
              >
                {clearing ? "Clearing..." : "Clear Audience"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

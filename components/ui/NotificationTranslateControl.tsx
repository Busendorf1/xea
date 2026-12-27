"use client";

import React from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { useInlineTranslation } from "./useInlineTranslation";

interface NotificationTranslateControlProps {
  title: string;
  message: string;
  onRender: (content: {
    displayTitle: string;
    displayMessage: string;
    dir?: "ltr" | "rtl";
    controls: React.ReactNode;
  }) => React.ReactNode;
}

/**
 * Adds on-demand inline DeepL translation to dynamic notification items without
 * altering mark-as-read or selection behavior. Legal/financial sentences stay English.
 */
export function NotificationTranslateControl({
  title,
  message,
  onRender,
}: NotificationTranslateControlProps) {
  const { language, t } = useI18n();
  const cleanTitle = String(title || "").trim();
  const cleanMessage = String(message || "").trim();
  const combined = cleanTitle && cleanMessage ? `${cleanTitle}\n\n${cleanMessage}` : cleanTitle || cleanMessage;

  const tr = useInlineTranslation({
    sourceText: combined,
    scope: "notification_content",
  });

  let displayTitle = cleanTitle;
  let displayMessage = cleanMessage;
  if (tr.activeTranslation) {
    const raw = tr.activeTranslation.text.trim();
    if (cleanTitle && cleanMessage) {
      const idx = raw.indexOf("\n\n");
      if (idx >= 0) {
        displayTitle = raw.slice(0, idx).trim();
        displayMessage = raw.slice(idx + 2).trim();
      } else {
        const singleIdx = raw.indexOf("\n");
        if (singleIdx >= 0) {
          displayTitle = raw.slice(0, singleIdx).trim();
          displayMessage = raw.slice(singleIdx + 1).trim();
        } else {
          displayMessage = raw;
        }
      }
    } else if (cleanTitle) {
      displayTitle = raw;
    } else {
      displayMessage = raw;
    }
  }

  const label = tr.isTranslating
    ? t("translate.translating", "Translating...")
    : tr.activeTranslation
    ? t("translate.showOriginal", "Show original text")
    : t("translate.highlight", "Translate");

  const controls =
    combined && (language !== "en" || tr.activeTranslation || tr.notice) ? (
      <div
        style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4, flexWrap: "wrap" }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          disabled={tr.isTranslating}
          onClick={(e) => {
            e.stopPropagation();
            void tr.toggleTranslate();
          }}
          style={{
            background: "transparent",
            border: "none",
            padding: 0,
            color: "var(--primary, #2563eb)",
            fontSize: 11,
            fontWeight: 600,
            cursor: tr.isTranslating ? "wait" : "pointer",
            opacity: tr.isTranslating ? 0.65 : 1,
          }}
        >
          {label}
        </button>
        {tr.notice ? (
          <span style={{ fontSize: 10.5, color: "var(--text-muted, #64748b)" }}>{tr.notice}</span>
        ) : null}
      </div>
    ) : null;

  return (
    <>
      {onRender({
        displayTitle,
        displayMessage,
        dir: tr.activeTranslation?.dir,
        controls,
      })}
    </>
  );
}

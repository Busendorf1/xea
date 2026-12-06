"use client";

import React from "react";
import { X } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminDirectPost.module.css";
import { ADMIN_BEHAVIORAL_SEGMENTS } from "@/lib/targeting/behavioralSegmentDefs";

export interface BehavioralTargetingSectionProps {
  title: string;
  selectedSegments: string[];
  onToggleSegment: (segmentId: string) => void;
  onClearAll: () => void;
  targetUserEmails: string;
  onChangeTargetUserEmails: (val: string) => void;
}

export function BehavioralTargetingSection({
  title,
  selectedSegments,
  onToggleSegment,
  onClearAll,
  targetUserEmails,
  onChangeTargetUserEmails,
}: BehavioralTargetingSectionProps) {
  const activeCount =
    selectedSegments.length + (targetUserEmails.trim() ? 1 : 0);

  return (
    <div className={styles.directBrandSectionBox}>
      <div className={styles.directSubSectionHeader}>
        <div>
          <strong>{title}</strong>
          <span className={localStyles.subHint}>
            Optional O(1) cohort filter — leave empty to broadcast to everyone matching standard category/geo rules
          </span>
        </div>
        {activeCount > 0 && (
          <button
            type="button"
            onClick={onClearAll}
            className={styles.clearInlineBtn}
          >
            <X size={12} /> Clear ({selectedSegments.length} segments)
          </button>
        )}
      </div>

      <div className={`${styles.optionsGrid} ${localStyles.segmentsGrid}`}>
        {ADMIN_BEHAVIORAL_SEGMENTS.map((seg) => {
          const checked = selectedSegments.includes(seg.id);
          return (
            <label
              key={seg.id}
              className={styles.optionLabel}
              title={seg.description}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onToggleSegment(seg.id)}
              />
              <span>{seg.label}</span>
            </label>
          );
        })}
      </div>

      <div className={`${styles.formGroup} ${localStyles.emailsGroup}`}>
        <label className={styles.formLabel}>
          Specific Target Account Emails (Optional — comma or newline separated, max 500)
        </label>
        <textarea
          rows={2}
          placeholder="e.g. buyer1@example.com, advertiser@brand.com"
          value={targetUserEmails}
          onChange={(e) => onChangeTargetUserEmails(e.target.value)}
          className={styles.textareaField}
        />
      </div>
    </div>
  );
}

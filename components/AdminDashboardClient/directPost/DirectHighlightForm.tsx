"use client";

import React from "react";
import { Megaphone, Sparkles, Upload, X } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "../adminStyles";
import localStyles from "../AdminDirectPost.module.css";
import { BehavioralTargetingSection } from "./BehavioralTargetingSection";
import type { DirectHighlightFormState } from "./types";

interface DirectHighlightFormProps {
  highlightForm: DirectHighlightFormState;
  setHighlightForm: React.Dispatch<React.SetStateAction<DirectHighlightFormState>>;
  highlightFormFile: File | null;
  setHighlightFormFile: (file: File | null) => void;
  highlightLogoFile: File | null;
  setHighlightLogoFile: React.Dispatch<React.SetStateAction<File | null>>;
  interestsList: string[];
  handlePostHighlightDirect: (e: React.FormEvent) => void;
  uploading: boolean;
}

export function DirectHighlightForm({
  highlightForm,
  setHighlightForm,
  highlightFormFile,
  setHighlightFormFile,
  highlightLogoFile,
  setHighlightLogoFile,
  interestsList,
  handlePostHighlightDirect,
  uploading,
}: DirectHighlightFormProps) {
  const isPlainHighlight = highlightForm.postStyle === "plain";

  const highlightLogoPreviewUrl = React.useMemo(() => {
    if (highlightLogoFile) return URL.createObjectURL(highlightLogoFile);
    return highlightForm.customLogoUrl.trim() || null;
  }, [highlightLogoFile, highlightForm.customLogoUrl]);

  React.useEffect(() => {
    return () => {
      if (highlightLogoPreviewUrl && highlightLogoPreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(highlightLogoPreviewUrl);
      }
    };
  }, [highlightLogoPreviewUrl]);

  return (
    <form onSubmit={handlePostHighlightDirect} className={`${styles.form} ${styles.adminCls_61}`}>
      <h2 className={styles.adminCls_56}>
        <Sparkles size={18} className={localStyles.highlightTitleIcon} />
        <span>Publish Free Direct Highlight</span>
      </h2>
      <p className={styles.adminCls_57}>
        Publishes straight to <code>newsactive</code> with ₦0 payment and instant O(1) highlights pool invalidation.
      </p>

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Highlight Style Mode</label>
        <div className={styles.postStyleSelectorGrid}>
          <button
            type="button"
            onClick={() =>
              setHighlightForm({ ...highlightForm, postStyle: "plain" })
            }
            className={`${styles.postStyleCardBtn} ${
              isPlainHighlight ? styles.postStyleCardBtnActive : ""
            }`}
          >
            <div className={styles.postStyleCardTitleRow}>
              <Megaphone size={15} />
              <strong>Plain Highlight</strong>
            </div>
            <span className={styles.postStyleCardDesc}>
              Clean editorial story with no custom sponsor branding.
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              setHighlightForm({ ...highlightForm, postStyle: "branded" })
            }
            className={`${styles.postStyleCardBtn} ${
              !isPlainHighlight ? styles.postStyleCardBtnActive : ""
            }`}
          >
            <div className={styles.postStyleCardTitleRow}>
              <Sparkles size={15} />
              <strong>Branded Highlight</strong>
            </div>
            <span className={styles.postStyleCardDesc}>
              Includes optional Custom Brand Name &amp; Custom Logo.
            </span>
          </button>
        </div>
      </div>

      {!isPlainHighlight && (
        <div className={styles.directBrandSectionBox}>
          <div className={styles.directSubSectionHeader}>
            <strong>Optional Highlight Brand Identity</strong>
            <span>₦0 Free Admin Highlight</span>
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Custom Brand Name (Optional)</label>
            <input
              type="text"
              maxLength={60}
              placeholder="e.g. Paayh Spotlight"
              value={highlightForm.customBrandName}
              onChange={(e) =>
                setHighlightForm({
                  ...highlightForm,
                  customBrandName: e.target.value,
                })
              }
              className={styles.inputField}
            />
          </div>

          <div className={styles.gridTwoCol}>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Upload Brand Logo</label>
              <label className={styles.logoUploadTrigger}>
                <Upload size={14} />
                <span>
                  {highlightLogoFile ? highlightLogoFile.name : "Choose Logo..."}
                </span>
                <input
                  type="file"
                  accept="image/*"
                  className={localStyles.hiddenFileInput}
                  onChange={(e) => {
                    const file = e.target.files?.[0] || null;
                    setHighlightLogoFile(file);
                  }}
                />
              </label>
              {highlightLogoFile && (
                <button
                  type="button"
                  onClick={() => setHighlightLogoFile(null)}
                  className={styles.clearInlineBtn}
                >
                  <X size={12} /> Clear file
                </button>
              )}
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Or Logo URL</label>
              <input
                type="text"
                placeholder="https://..."
                value={highlightForm.customLogoUrl}
                onChange={(e) =>
                  setHighlightForm({
                    ...highlightForm,
                    customLogoUrl: e.target.value,
                  })
                }
                className={styles.inputField}
              />
            </div>
          </div>

          {highlightLogoPreviewUrl && (
            <div className={styles.brandPreviewRow}>
              <img
                src={highlightLogoPreviewUrl}
                alt="Highlight brand logo preview"
                className={styles.adminBrandLogoThumb}
              />
              <span className={styles.adminBrandNameText}>
                {highlightForm.customBrandName.trim().replace(/^@+/, "") ||
                  "Highlight Brand Preview"}
              </span>
            </div>
          )}
        </div>
      )}

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Publisher / Audit Email</label>
        <input
          type="email"
          required
          value={highlightForm.userEmail}
          onChange={(e) =>
            setHighlightForm({ ...highlightForm, userEmail: e.target.value })
          }
          className={styles.inputField}
        />
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Highlight Title</label>
        <input
          type="text"
          required
          maxLength={150}
          placeholder="Enter highlight headline..."
          value={highlightForm.title}
          onChange={(e) =>
            setHighlightForm({ ...highlightForm, title: e.target.value })
          }
          className={styles.inputField}
        />
      </div>

      <div className={styles.gridTwoCol}>
        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Category Interest</label>
          <select
            value={highlightForm.interest}
            onChange={(e) =>
              setHighlightForm({ ...highlightForm, interest: e.target.value })
            }
            className={styles.selectField}
          >
            {interestsList.map((int) => (
              <option key={int} value={int}>
                {int}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Duration (Days)</label>
          <input
            type="number"
            required
            min={1}
            max={90}
            value={highlightForm.campaignDays}
            onChange={(e) =>
              setHighlightForm({
                ...highlightForm,
                campaignDays: parseInt(e.target.value, 10) || 3,
              })
            }
            className={styles.inputField}
          />
        </div>
      </div>

      <div className={styles.gridTwoCol}>
        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Target Country</label>
          <input
            type="text"
            placeholder="Global (or e.g. Nigeria)"
            value={highlightForm.country}
            onChange={(e) =>
              setHighlightForm({ ...highlightForm, country: e.target.value })
            }
            className={styles.inputField}
          />
        </div>

        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Cost / Budget (₦)</label>
          <input
            type="text"
            disabled
            value="₦0 (Free Highlight)"
            className={`${styles.inputField} ${styles.adminCls_60}`}
          />
        </div>
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Select Cover Image</label>
        <input
          type="file"
          required
          accept="image/*"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) setHighlightFormFile(file);
          }}
          className={styles.adminCls_58}
        />
        {highlightFormFile && (
          <div className={styles.adminCls_59}>Selected: {highlightFormFile.name}</div>
        )}
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Highlight Story Details</label>
        <textarea
          required
          rows={5}
          placeholder="Write highlight story details..."
          value={highlightForm.content}
          onChange={(e) =>
            setHighlightForm({ ...highlightForm, content: e.target.value })
          }
          className={styles.textareaField}
        />
      </div>

      <BehavioralTargetingSection
        title="Behavioral & Advertiser Targeting (Optional)"
        selectedSegments={highlightForm.targetBehaviorSegments || []}
        onToggleSegment={(segId) =>
          setHighlightForm((prev) => {
            const list = prev.targetBehaviorSegments || [];
            return {
              ...prev,
              targetBehaviorSegments: list.includes(segId)
                ? list.filter((s) => s !== segId)
                : [...list, segId],
            };
          })
        }
        onClearAll={() =>
          setHighlightForm((prev) => ({
            ...prev,
            targetBehaviorSegments: [],
            targetUserEmails: "",
          }))
        }
        targetUserEmails={highlightForm.targetUserEmails || ""}
        onChangeTargetUserEmails={(val) =>
          setHighlightForm((prev) => ({ ...prev, targetUserEmails: val }))
        }
      />

      <Button
        type="submit"
        variant="primary"
        size="lg"
        loading={uploading}
        disabled={uploading}
      >
        Publish Free Highlight Directly
      </Button>
    </form>
  );
}

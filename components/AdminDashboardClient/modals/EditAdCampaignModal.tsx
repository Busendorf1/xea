"use client";

import React, { useState } from "react";
import { XCircle, Upload, X, Loader2 } from "lucide-react";
import Button from "@/components/ui/Button";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import styles from "../adminStyles";
import localStyles from "../AdminDashboardModals.module.css";
import directStyles from "../AdminDirectPost.module.css";
import { AdminPollResultsBox } from "../AdminPollResultsBox";
import { uploadAdminMediaAsset } from "../adminDirectUploadHelper";
import { isoToDatetimeLocal } from "../directPost/scheduleDateUtils";
import {
  formatPhoneInputLive,
  normalizePhoneToE164,
  PHONE_FORMAT_HINT,
  PHONE_PLACEHOLDER,
} from "@/lib/utils/phoneFormat";

interface EditAdCampaignModalProps {
  editAdData: any;
  setEditAdData: (d: any) => void;
  handleSaveAdEdit: (e: React.FormEvent) => void;
}

export function EditAdCampaignModal({
  editAdData,
  setEditAdData,
  handleSaveAdEdit,
}: EditAdCampaignModalProps) {
  const [uploadingLogo, setUploadingLogo] = useState(false);

  if (!editAdData) return null;

  const currentLogoUrl = String(
    editAdData.custom_logo_url ?? editAdData.custom_sponsor_logo ?? ""
  ).trim();
  const currentBrandPreview =
    String(editAdData.custom_brand_name ?? editAdData.custom_sponsor_name ?? "")
      .trim()
      .replace(/^@+/, "") || "Paayh";

  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.target;
    const file = inputEl.files?.[0];
    inputEl.value = "";
    if (!file) return;
    const isImage =
      file.type.startsWith("image/") ||
      /\.(jpg|jpeg|png|webp|gif|svg)$/i.test(file.name);
    if (!isImage) {
      showAppleAlert("Please select a valid image file for the logo.", "warning");
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      showAppleAlert("Logo image must be smaller than 8 MB.", "warning");
      return;
    }
    setUploadingLogo(true);
    try {
      const uploadedUrl = await uploadAdminMediaAsset(
        file,
        "ad-media",
        `${editAdData.id || Date.now()}_logo`
      );
      if (!uploadedUrl) {
        throw new Error("Logo upload returned an empty URL.");
      }
      setEditAdData((prev: any) =>
        prev
          ? {
              ...prev,
              custom_logo_url: uploadedUrl,
              custom_sponsor_logo: uploadedUrl,
            }
          : prev
      );
    } catch (err: any) {
      showAppleAlert(err?.message || "Failed to upload logo image.", "warning");
    } finally {
      setUploadingLogo(false);
    }
  };

  return (
    <div className={`${styles.modalOverlay} ${localStyles.modalFontRoot}`}>
      <div className={`${styles.modalContent} ${styles.adminCls_167}`}>
        <div className={styles.modalHeader}>
          <h3 className={styles.modalTitle}>Edit Ad Campaign Details</h3>
          <button onClick={() => setEditAdData(null)} className={styles.btnClose}>
            <XCircle size={24} />
          </button>
        </div>

        <form onSubmit={handleSaveAdEdit}>
          <div className={styles.modalBody}>
            {editAdData.is_admin_post && (
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Admin Post Style</label>
                <select
                  value={editAdData.post_style || "branded"}
                  onChange={(e) =>
                    setEditAdData({ ...editAdData, post_style: e.target.value })
                  }
                  className={styles.selectField}
                >
                  <option value="branded">Branded Platform Advert (Custom Brand/Logo + CTAs/Polls, No Earn/Seen/Mutual)</option>
                  <option value="plain">Notice / Broadcast (No Brand / No CTA / No Earn/Seen/Mutual)</option>
                </select>
              </div>
            )}

            {editAdData.is_admin_post && editAdData.post_style !== "plain" && (
              <div className={styles.directBrandSectionBox}>
                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Custom Brand Name (Optional)</label>
                  <input
                    type="text"
                    maxLength={60}
                    placeholder="e.g. Paayh, Admin, Team (blank = Paayh)"
                    value={editAdData.custom_brand_name ?? editAdData.custom_sponsor_name ?? ""}
                    onChange={(e) =>
                      setEditAdData({
                        ...editAdData,
                        custom_brand_name: e.target.value,
                        custom_sponsor_name: e.target.value,
                      })
                    }
                    className={styles.inputField}
                  />
                </div>

                <div className={styles.gridTwoCol}>
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Upload Custom Logo</label>
                    <label className={styles.logoUploadTrigger}>
                      {uploadingLogo ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
                      <span>{uploadingLogo ? "Uploading..." : "Choose Logo Image..."}</span>
                      <input
                        type="file"
                        accept="image/*"
                        disabled={uploadingLogo}
                        className={directStyles.hiddenFileInput}
                        onChange={handleLogoFileChange}
                      />
                    </label>
                  </div>

                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Or Custom Logo URL</label>
                    <input
                      type="text"
                      placeholder="https://..."
                      value={editAdData.custom_logo_url ?? editAdData.custom_sponsor_logo ?? ""}
                      onChange={(e) =>
                        setEditAdData({
                          ...editAdData,
                          custom_logo_url: e.target.value,
                          custom_sponsor_logo: e.target.value,
                        })
                      }
                      className={styles.inputField}
                    />
                  </div>
                </div>

                {currentLogoUrl && (
                  <div className={styles.brandPreviewRow}>
                    <img
                      src={currentLogoUrl}
                      alt="Custom brand logo preview"
                      className={styles.adminBrandLogoThumb}
                    />
                    <span className={styles.adminBrandNameText}>{currentBrandPreview}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setEditAdData({
                          ...editAdData,
                          custom_logo_url: "",
                          custom_sponsor_logo: "",
                        })
                      }
                      className={styles.clearInlineBtn}
                    >
                      <X size={12} /> Clear
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Target Impressions</label>
              <input
                type="number"
                required
                value={editAdData.impressions || 1000}
                onChange={(e) =>
                  setEditAdData({ ...editAdData, impressions: parseInt(e.target.value) || 0 })
                }
                className={styles.inputField}
              />
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Campaign Duration (Days)</label>
              <input
                type="number"
                required
                value={editAdData.campaign_days || 5}
                onChange={(e) =>
                  setEditAdData({ ...editAdData, campaign_days: parseInt(e.target.value) || 0 })
                }
                className={styles.inputField}
              />
            </div>

            <div className={styles.gridTwoCol}>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Scheduled Start (Optional)</label>
                <input
                  type="datetime-local"
                  value={isoToDatetimeLocal(editAdData.scheduled_start_at)}
                  onChange={(e) =>
                    setEditAdData({
                      ...editAdData,
                      scheduled_start_at: e.target.value || null,
                    })
                  }
                  className={styles.inputField}
                />
              </div>

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Scheduled End (Optional)</label>
                <input
                  type="datetime-local"
                  min={isoToDatetimeLocal(editAdData.scheduled_start_at) || undefined}
                  value={isoToDatetimeLocal(editAdData.scheduled_end_at)}
                  onChange={(e) =>
                    setEditAdData({
                      ...editAdData,
                      scheduled_end_at: e.target.value || null,
                    })
                  }
                  className={styles.inputField}
                />
              </div>
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Frequency Cap (Views per User)</label>
              <select
                value={editAdData.user_frequency_cap || 1}
                onChange={(e) =>
                  setEditAdData({
                    ...editAdData,
                    user_frequency_cap: parseInt(e.target.value) || 1,
                  })
                }
                className={styles.selectField}
              >
                {Array.from(
                  new Set([
                    1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
                    ...(Number(editAdData.user_frequency_cap) > 10
                      ? [Math.floor(Number(editAdData.user_frequency_cap))]
                      : []),
                  ])
                ).map((val) => (
                  <option key={val} value={val}>
                    {val} view(s)
                  </option>
                ))}
              </select>
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Ad Content Text</label>
              <textarea
                required
                value={editAdData.ad_content || ""}
                onChange={(e) => setEditAdData({ ...editAdData, ad_content: e.target.value })}
                className={styles.textareaField}
              />
            </div>

            {editAdData.post_style !== "plain" && (
              <>
                <div className={styles.gridTwoCol}>
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Action Phone Link</label>
                    <input
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel"
                      maxLength={16}
                      placeholder={PHONE_PLACEHOLDER}
                      value={editAdData.action_phone || ""}
                      onChange={(e) =>
                        setEditAdData({
                          ...editAdData,
                          action_phone: formatPhoneInputLive(e.target.value),
                        })
                      }
                      onBlur={() => {
                        const normalized = normalizePhoneToE164(editAdData.action_phone);
                        if (normalized && normalized !== editAdData.action_phone) {
                          setEditAdData({ ...editAdData, action_phone: normalized });
                        }
                      }}
                      className={styles.inputField}
                    />
                  </div>

                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Action Whatsapp Link</label>
                    <input
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel"
                      maxLength={16}
                      placeholder={PHONE_PLACEHOLDER}
                      value={editAdData.action_whatsapp || ""}
                      onChange={(e) =>
                        setEditAdData({
                          ...editAdData,
                          action_whatsapp: formatPhoneInputLive(e.target.value),
                        })
                      }
                      onBlur={() => {
                        const normalized = normalizePhoneToE164(editAdData.action_whatsapp);
                        if (normalized && normalized !== editAdData.action_whatsapp) {
                          setEditAdData({ ...editAdData, action_whatsapp: normalized });
                        }
                      }}
                      className={styles.inputField}
                    />
                  </div>
                </div>
                <p style={{ fontSize: "0.74rem", color: "var(--text-muted)", margin: "0 0 8px" }}>
                  {PHONE_FORMAT_HINT}
                </p>

                <div className={styles.gridTwoCol}>
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Action Website Link</label>
                    <input
                      type="text"
                      value={editAdData.action_website || ""}
                      onChange={(e) =>
                        setEditAdData({ ...editAdData, action_website: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>

                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Action Email Link</label>
                    <input
                      type="email"
                      value={editAdData.action_email || ""}
                      onChange={(e) =>
                        setEditAdData({ ...editAdData, action_email: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>
                </div>
              </>
            )}

            <AdminPollResultsBox ad={editAdData} compact />
          </div>

          <div className={styles.modalFooter}>
            <Button type="button" variant="secondary" size="sm" onClick={() => setEditAdData(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={uploadingLogo}>
              {uploadingLogo ? "Uploading Logo..." : "Save Updates"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

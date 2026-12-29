"use client";

import React, { useState } from "react";
import { XCircle, Upload, X, Loader2 } from "lucide-react";
import Button from "@/components/ui/Button";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import styles from "../adminStyles";
import localStyles from "../AdminDashboardModals.module.css";
import directStyles from "../AdminDirectPost.module.css";
import { uploadAdminMediaAsset } from "../adminDirectUploadHelper";

interface EditHighlightModalProps {
  editHighlightData: any;
  setEditHighlightData: (d: any) => void;
  handleSaveHighlightEdit: (e: React.FormEvent) => void;
  interestsList: string[];
}

export function EditHighlightModal({
  editHighlightData,
  setEditHighlightData,
  handleSaveHighlightEdit,
  interestsList,
}: EditHighlightModalProps) {
  const [uploadingLogo, setUploadingLogo] = useState(false);

  if (!editHighlightData) return null;

  const currentLogoUrl = String(editHighlightData.custom_logo_url ?? "").trim();
  const currentBrandPreview =
    String(editHighlightData.custom_brand_name ?? editHighlightData.custom_sponsor_name ?? "")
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
        "news",
        `${editHighlightData.id || Date.now()}_logo`
      );
      if (!uploadedUrl) {
        throw new Error("Logo upload returned an empty URL.");
      }
      setEditHighlightData((prev: any) =>
        prev ? { ...prev, custom_logo_url: uploadedUrl } : prev
      );
    } catch (err: any) {
      showAppleAlert(err?.message || "Failed to upload logo image.", "warning");
    } finally {
      setUploadingLogo(false);
    }
  };

  return (
    <div className={`${styles.modalOverlay} ${localStyles.modalFontRoot}`}>
      <div className={`${styles.modalContent} ${styles.adminCls_168}`}>
        <div className={styles.modalHeader}>
          <h3 className={styles.modalTitle}>Edit Business Highlight</h3>
          <button onClick={() => setEditHighlightData(null)} className={styles.btnClose}>
            <XCircle size={24} />
          </button>
        </div>

        <form onSubmit={handleSaveHighlightEdit}>
          <div className={styles.modalBody}>
            {editHighlightData.is_admin_post && (
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Highlight Post Style</label>
                <select
                  value={editHighlightData.post_style || "branded"}
                  onChange={(e) =>
                    setEditHighlightData({ ...editHighlightData, post_style: e.target.value })
                  }
                  className={styles.selectField}
                >
                  <option value="branded">Branded Highlight (Custom Brand / Logo)</option>
                  <option value="plain">Plain Highlight (No Brand / Logo)</option>
                </select>
              </div>
            )}

            {editHighlightData.is_admin_post && editHighlightData.post_style !== "plain" && (
              <div className={styles.directBrandSectionBox}>
                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Custom Brand Name (Optional)</label>
                  <input
                    type="text"
                    maxLength={60}
                    placeholder="e.g. Paayh, Admin, Team (blank = Paayh)"
                    value={editHighlightData.custom_brand_name ?? ""}
                    onChange={(e) =>
                      setEditHighlightData({
                        ...editHighlightData,
                        custom_brand_name: e.target.value,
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
                      value={editHighlightData.custom_logo_url ?? ""}
                      onChange={(e) =>
                        setEditHighlightData({
                          ...editHighlightData,
                          custom_logo_url: e.target.value,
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
                      alt="Custom highlight logo preview"
                      className={styles.adminBrandLogoThumb}
                    />
                    <span className={styles.adminBrandNameText}>{currentBrandPreview}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setEditHighlightData({
                          ...editHighlightData,
                          custom_logo_url: "",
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
              <label className={styles.formLabel}>Highlight Title</label>
              <input
                type="text"
                required
                value={editHighlightData.title || ""}
                onChange={(e) =>
                  setEditHighlightData({ ...editHighlightData, title: e.target.value })
                }
                className={styles.inputField}
              />
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Interest Category</label>
              <select
                value={editHighlightData.interest || "Business"}
                onChange={(e) =>
                  setEditHighlightData({ ...editHighlightData, interest: e.target.value })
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
              <label className={styles.formLabel}>Cover Image URL</label>
              <input
                type="text"
                required
                value={editHighlightData.image_url || ""}
                onChange={(e) =>
                  setEditHighlightData({ ...editHighlightData, image_url: e.target.value })
                }
                className={styles.inputField}
              />
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Details Content</label>
              <textarea
                required
                value={editHighlightData.content || ""}
                onChange={(e) =>
                  setEditHighlightData({ ...editHighlightData, content: e.target.value })
                }
                className={styles.textareaField}
              />
            </div>
          </div>

          <div className={styles.modalFooter}>
            <Button type="button" variant="secondary" size="sm" onClick={() => setEditHighlightData(null)}>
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

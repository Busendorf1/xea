"use client";

import React from "react";
import { XCircle } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminDashboardModals.module.css";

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
  if (!editHighlightData) return null;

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
              <div className={styles.gridTwoCol}>
                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Custom Brand Name</label>
                  <input
                    type="text"
                    maxLength={60}
                    placeholder="e.g. Paayh Newsroom"
                    value={editHighlightData.custom_brand_name || ""}
                    onChange={(e) =>
                      setEditHighlightData({
                        ...editHighlightData,
                        custom_brand_name: e.target.value,
                      })
                    }
                    className={styles.inputField}
                  />
                </div>
                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Custom Logo URL</label>
                  <input
                    type="text"
                    placeholder="https://..."
                    value={editHighlightData.custom_logo_url || ""}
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
            <button
              type="button"
              onClick={() => setEditHighlightData(null)}
              className={styles.btnAction}
            >
              Cancel
            </button>
            <button type="submit" className={styles.btnSubmit}>
              Save Updates
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

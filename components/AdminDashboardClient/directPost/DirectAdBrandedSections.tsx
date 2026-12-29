"use client";

import React from "react";
import { Plus, Trash2, BarChart3, Upload, X } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminDirectPost.module.css";
import {
  MAX_POLL_OPTIONS,
  MIN_POLL_OPTIONS,
  type DirectAdFormState,
} from "./types";
import {
  formatPhoneInputLive,
  normalizePhoneToE164,
  PHONE_FORMAT_HINT,
  PHONE_PLACEHOLDER,
} from "@/lib/utils/phoneFormat";

interface DirectAdBrandIdentityBoxProps {
  adForm: DirectAdFormState;
  setAdForm: React.Dispatch<React.SetStateAction<DirectAdFormState>>;
  adLogoFile: File | null;
  setAdLogoFile: React.Dispatch<React.SetStateAction<File | null>>;
  adLogoPreviewUrl: string | null;
}

export function DirectAdBrandIdentityBox({
  adForm,
  setAdForm,
  adLogoFile,
  setAdLogoFile,
  adLogoPreviewUrl,
}: DirectAdBrandIdentityBoxProps) {
  return (
    <div className={styles.directBrandSectionBox}>
      <div className={styles.directSubSectionHeader}>
        <strong>Custom Brand Identity</strong>
        <span>Type any name — leave blank to fall back to Paayh (no @ prefix)</span>
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Custom Brand Name (Optional)</label>
        <input
          type="text"
          maxLength={60}
          placeholder="e.g. Paayh, Admin, Team, or partner brand (blank = Paayh)"
          value={adForm.customBrandName}
          onChange={(e) =>
            setAdForm({ ...adForm, customBrandName: e.target.value })
          }
          className={styles.inputField}
        />
      </div>

      <div className={styles.gridTwoCol}>
        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Upload Custom Logo (CDN)</label>
          <label className={styles.logoUploadTrigger}>
            <Upload size={14} />
            <span>{adLogoFile ? adLogoFile.name : "Choose Logo Image..."}</span>
            <input
              type="file"
              accept="image/*"
              className={localStyles.hiddenFileInput}
              onChange={(e) => {
                const file = e.target.files?.[0] || null;
                setAdLogoFile(file);
              }}
            />
          </label>
          {adLogoFile && (
            <button
              type="button"
              onClick={() => setAdLogoFile(null)}
              className={styles.clearInlineBtn}
            >
              <X size={12} /> Clear file
            </button>
          )}
        </div>

        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Or Paste Logo URL</label>
          <input
            type="text"
            placeholder="https://..."
            value={adForm.customLogoUrl}
            onChange={(e) =>
              setAdForm({ ...adForm, customLogoUrl: e.target.value })
            }
            className={styles.inputField}
          />
        </div>
      </div>

      {adLogoPreviewUrl && (
        <div className={styles.brandPreviewRow}>
          <img
            src={adLogoPreviewUrl}
            alt="Custom logo preview"
            className={styles.adminBrandLogoThumb}
          />
          <span className={styles.adminBrandNameText}>
            {adForm.customBrandName.trim().replace(/^@+/, "") || "Paayh"}
          </span>
        </div>
      )}
    </div>
  );
}

interface DirectAdBrandedCtasAndPollProps {
  adForm: DirectAdFormState;
  setAdForm: React.Dispatch<React.SetStateAction<DirectAdFormState>>;
}

export function DirectAdBrandedCtasAndPoll({
  adForm,
  setAdForm,
}: DirectAdBrandedCtasAndPollProps) {
  const handlePollOptionChange = (idx: number, val: string) => {
    const next = [...adForm.pollOptions];
    next[idx] = val;
    setAdForm({ ...adForm, pollOptions: next });
  };

  const handleAddPollOption = () => {
    if (adForm.pollOptions.length >= MAX_POLL_OPTIONS) return;
    setAdForm({ ...adForm, pollOptions: [...adForm.pollOptions, ""] });
  };

  const handleRemovePollOption = (idx: number) => {
    if (adForm.pollOptions.length <= MIN_POLL_OPTIONS) return;
    setAdForm({
      ...adForm,
      pollOptions: adForm.pollOptions.filter((_, i) => i !== idx),
    });
  };

  return (
    <>
      {adForm.adType === "product_sales" && (
        <div className={styles.directBrandSectionBox}>
          <div className={styles.directSubSectionHeader}>
            <strong>Product Sales Details</strong>
            <span>Shown as product showcase CTA</span>
          </div>
          <div className={styles.gridTwoCol}>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Product Name</label>
              <input
                type="text"
                maxLength={80}
                placeholder="e.g. Paayh Merch Pack"
                value={adForm.productName}
                onChange={(e) =>
                  setAdForm({ ...adForm, productName: e.target.value })
                }
                className={styles.inputField}
              />
            </div>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Price (₦)</label>
              <input
                type="text"
                placeholder="e.g. 15000"
                value={adForm.productPrice}
                onChange={(e) =>
                  setAdForm({ ...adForm, productPrice: e.target.value })
                }
                className={styles.inputField}
              />
            </div>
          </div>
          <div className={styles.gridTwoCol}>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Product CTA Label</label>
              <select
                value={adForm.productCtaType}
                onChange={(e) =>
                  setAdForm({ ...adForm, productCtaType: e.target.value })
                }
                className={styles.selectField}
              >
                <option value="buy_now">Buy Now</option>
                <option value="shop_now">Shop Now</option>
                <option value="order_now">Order Now</option>
                <option value="learn_more">Learn More</option>
              </select>
            </div>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Product Checkout Link</label>
              <input
                type="url"
                placeholder="https://..."
                value={adForm.productCtaLink}
                onChange={(e) =>
                  setAdForm({ ...adForm, productCtaLink: e.target.value })
                }
                className={styles.inputField}
              />
            </div>
          </div>
        </div>
      )}

      <div className={styles.directBrandSectionBox}>
        <div className={styles.directSubSectionHeader}>
          <strong>Interactive CTA Links (Optional)</strong>
          <span>All CTAs permitted on Admin Branded Ads</span>
        </div>

        <div className={styles.gridTwoCol}>
          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Phone CTA</label>
            <input
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              maxLength={16}
              placeholder={PHONE_PLACEHOLDER}
              value={adForm.actionPhone}
              onChange={(e) =>
                setAdForm({ ...adForm, actionPhone: formatPhoneInputLive(e.target.value) })
              }
              onBlur={() => {
                const normalized = normalizePhoneToE164(adForm.actionPhone);
                if (normalized && normalized !== adForm.actionPhone) {
                  setAdForm({ ...adForm, actionPhone: normalized });
                }
              }}
              className={styles.inputField}
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>WhatsApp CTA</label>
            <input
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              maxLength={16}
              placeholder={PHONE_PLACEHOLDER}
              value={adForm.actionWhatsapp}
              onChange={(e) =>
                setAdForm({ ...adForm, actionWhatsapp: formatPhoneInputLive(e.target.value) })
              }
              onBlur={() => {
                const normalized = normalizePhoneToE164(adForm.actionWhatsapp);
                if (normalized && normalized !== adForm.actionWhatsapp) {
                  setAdForm({ ...adForm, actionWhatsapp: normalized });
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
            <label className={styles.formLabel}>Website Link</label>
            <input
              type="text"
              placeholder="https://..."
              value={adForm.actionWebsite}
              onChange={(e) =>
                setAdForm({ ...adForm, actionWebsite: e.target.value })
              }
              className={styles.inputField}
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Email CTA</label>
            <input
              type="email"
              placeholder="hello@paayh.com"
              value={adForm.actionEmail}
              onChange={(e) =>
                setAdForm({ ...adForm, actionEmail: e.target.value })
              }
              className={styles.inputField}
            />
          </div>
        </div>

        <div className={styles.gridTwoCol}>
          <div className={styles.formGroup}>
            <label className={styles.formLabel}>iOS App Store Link</label>
            <input
              type="text"
              placeholder="https://apps.apple.com/..."
              value={adForm.actionIos}
              onChange={(e) =>
                setAdForm({ ...adForm, actionIos: e.target.value })
              }
              className={styles.inputField}
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Android Play Store Link</label>
            <input
              type="text"
              placeholder="https://play.google.com/..."
              value={adForm.actionAndroid}
              onChange={(e) =>
                setAdForm({ ...adForm, actionAndroid: e.target.value })
              }
              className={styles.inputField}
            />
          </div>
        </div>

        <div className={styles.gridTwoCol}>
          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Watch Now Video Link</label>
            <input
              type="text"
              placeholder="https://..."
              value={adForm.actionWatchNow}
              onChange={(e) =>
                setAdForm({ ...adForm, actionWatchNow: e.target.value })
              }
              className={styles.inputField}
            />
          </div>

          <div className={`${styles.formGroup} ${localStyles.readMoreGroup}`}>
            <label className={`${styles.optionLabel} ${localStyles.readMoreLabel}`}>
              <input
                type="checkbox"
                checked={adForm.enableReadMore}
                onChange={(e) =>
                  setAdForm({ ...adForm, enableReadMore: e.target.checked })
                }
              />
              <span>Enable &ldquo;Read More&rdquo; Long-Form Expansion</span>
            </label>
          </div>
        </div>
      </div>

      {/* Interactive Poll CTA Builder */}
      <div className={styles.directBrandSectionBox}>
        <div className={styles.directSubSectionHeader}>
          <label className={styles.pollToggleLabel}>
            <input
              type="checkbox"
              checked={adForm.enablePoll}
              onChange={(e) =>
                setAdForm({ ...adForm, enablePoll: e.target.checked })
              }
            />
            <BarChart3 size={15} color="var(--primary)" />
            <strong>Attach Interactive Audience Poll (2–5 Options)</strong>
          </label>
          <span>Live % bars + `clicks_poll` tracking</span>
        </div>

        {adForm.enablePoll && (
          <div className={styles.pollBuilderFields}>
            <div className={styles.formGroup}>
              <div className={styles.labelWithCounter}>
                <label className={styles.formLabel}>Poll Question</label>
                <span>{adForm.pollQuestion.length}/180</span>
              </div>
              <input
                type="text"
                required
                minLength={3}
                maxLength={180}
                placeholder="e.g. Which feature should Paayh ship next?"
                value={adForm.pollQuestion}
                onChange={(e) =>
                  setAdForm({ ...adForm, pollQuestion: e.target.value })
                }
                className={styles.inputField}
              />
            </div>

            <div className={styles.formGroup}>
              <div className={styles.labelWithCounter}>
                <label className={styles.formLabel}>
                  Poll Options ({adForm.pollOptions.length}/{MAX_POLL_OPTIONS})
                </label>
                {adForm.pollOptions.length < MAX_POLL_OPTIONS ? (
                  <button
                    type="button"
                    onClick={handleAddPollOption}
                    className={styles.pollAddOptionBtn}
                  >
                    <Plus size={13} /> Add Option
                  </button>
                ) : (
                  <span className={styles.pollMaxReachedTag}>Max 5 options</span>
                )}
              </div>

              <div className={styles.pollOptionsEditStack}>
                {adForm.pollOptions.map((opt, idx) => (
                  <div key={idx} className={styles.pollOptionInputRow}>
                    <input
                      type="text"
                      required
                      maxLength={80}
                      placeholder={`Option ${idx + 1}`}
                      value={opt}
                      onChange={(e) => handlePollOptionChange(idx, e.target.value)}
                      className={styles.inputField}
                    />
                    {adForm.pollOptions.length > MIN_POLL_OPTIONS && (
                      <button
                        type="button"
                        onClick={() => handleRemovePollOption(idx)}
                        className={styles.pollRemoveOptionBtn}
                        title="Remove option"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

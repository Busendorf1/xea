"use client";

import React from "react";
import { Megaphone, Sparkles } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "../adminStyles";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { BehavioralTargetingSection } from "./BehavioralTargetingSection";
import {
  DirectAdBrandIdentityBox,
  DirectAdBrandedCtasAndPoll,
} from "./DirectAdBrandedSections";
import type { DirectAdFormState } from "./types";

interface DirectAdFormProps {
  adForm: DirectAdFormState;
  setAdForm: React.Dispatch<React.SetStateAction<DirectAdFormState>>;
  adFormFiles: File[];
  setAdFormFiles: React.Dispatch<React.SetStateAction<File[]>>;
  adLogoFile: File | null;
  setAdLogoFile: React.Dispatch<React.SetStateAction<File | null>>;
  industriesList: string[];
  interestsList: string[];
  toggleIndustryFormSelection: (item: string) => void;
  toggleInterestFormSelection: (item: string) => void;
  handlePostAdDirect: (e: React.FormEvent) => void;
  uploading: boolean;
}

export function DirectAdForm({
  adForm,
  setAdForm,
  adFormFiles,
  setAdFormFiles,
  adLogoFile,
  setAdLogoFile,
  industriesList,
  interestsList,
  toggleIndustryFormSelection,
  toggleInterestFormSelection,
  handlePostAdDirect,
  uploading,
}: DirectAdFormProps) {
  const isPlainAd = adForm.postStyle === "plain";

  const adLogoPreviewUrl = React.useMemo(() => {
    if (adLogoFile) return URL.createObjectURL(adLogoFile);
    return adForm.customLogoUrl.trim() || null;
  }, [adLogoFile, adForm.customLogoUrl]);

  React.useEffect(() => {
    return () => {
      if (adLogoPreviewUrl && adLogoPreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(adLogoPreviewUrl);
      }
    };
  }, [adLogoPreviewUrl]);

  return (
    <form onSubmit={handlePostAdDirect} className={`${styles.form} ${styles.adminCls_55}`}>
      <h2 className={styles.adminCls_56}>
        <Megaphone size={18} color="var(--primary)" />
        <span>Publish Free Direct Feed Post / Ad</span>
      </h2>
      <p className={styles.adminCls_57}>
        Publishes immediately to <code>addsactive</code> with ₦0 budget, zero earn/verification activity, and instant L1+Redis feed cache invalidation.
      </p>

      {/* Post Style Selector */}
      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Post Style Mode</label>
        <div className={styles.postStyleSelectorGrid}>
          <button
            type="button"
            onClick={() => setAdForm({ ...adForm, postStyle: "plain" })}
            className={`${styles.postStyleCardBtn} ${
              isPlainAd ? styles.postStyleCardBtnActive : ""
            }`}
          >
            <div className={styles.postStyleCardTitleRow}>
              <Megaphone size={15} />
              <strong>Plain Announcement</strong>
            </div>
            <span className={styles.postStyleCardDesc}>
              Zero CTAs, no logo, no username, no &ldquo;Ad&rdquo; badge, no 3-dots menu, no earn bar.
            </span>
          </button>

          <button
            type="button"
            onClick={() => setAdForm({ ...adForm, postStyle: "branded" })}
            className={`${styles.postStyleCardBtn} ${
              !isPlainAd ? styles.postStyleCardBtnActive : ""
            }`}
          >
            <div className={styles.postStyleCardTitleRow}>
              <Sparkles size={15} />
              <strong>Branded Platform Ad</strong>
            </div>
            <span className={styles.postStyleCardDesc}>
              Custom Brand Name &amp; Logo, full CTAs, links &amp; interactive Poll (2–5 options), no earn bar.
            </span>
          </button>
        </div>
      </div>

      <div className={styles.directStyleNoticeBanner}>
        {isPlainAd ? (
          <span>
            <strong>Plain Announcement active:</strong> CTA links, poll options, custom brand name, and custom logo are stripped automatically so viewers see a clean announcement card.
          </span>
        ) : (
          <span>
            <strong>Branded Platform Ad active:</strong> Renders like a standard Feed ad card using your custom brand &amp; logo with all CTAs/links/polls enabled and ₦0 verification payout.
          </span>
        )}
      </div>

      {/* Branded Identity Section */}
      {!isPlainAd && (
        <DirectAdBrandIdentityBox
          adForm={adForm}
          setAdForm={setAdForm}
          adLogoFile={adLogoFile}
          setAdLogoFile={setAdLogoFile}
          adLogoPreviewUrl={adLogoPreviewUrl}
        />
      )}

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Publisher / Audit Email</label>
        <input
          type="email"
          required
          value={adForm.userEmail}
          onChange={(e) => setAdForm({ ...adForm, userEmail: e.target.value })}
          className={styles.inputField}
        />
      </div>

      <div className={styles.gridTwoCol}>
        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Ad Category Type</label>
          <select
            value={adForm.adType}
            onChange={(e) => setAdForm({ ...adForm, adType: e.target.value })}
            className={styles.selectField}
          >
            <option value="business">Business</option>
            <option value="product_sales">Product Sales</option>
            <option value="creators_and_artist">Creators and Artist</option>
            <option value="individual">Individual</option>
            <option value="politics">Politics</option>
            <option value="government">Government</option>
          </select>
        </div>

        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Media Type</label>
          <select
            value={adForm.adMediaType}
            onChange={(e) => {
              setAdForm({ ...adForm, adMediaType: e.target.value });
              setAdFormFiles([]);
            }}
            className={styles.selectField}
          >
            <option value="text">Text Only</option>
            <option value="image">Image(s) (Up to 4)</option>
            <option value="video">Video Only (Max 1)</option>
            <option value="mixed">Mixed (Up to 3 Images + 1 Video)</option>
          </select>
        </div>
      </div>

      {adForm.adMediaType !== "text" && (
        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Select Creative Files</label>
          <input
            type="file"
            required
            multiple={adForm.adMediaType !== "video"}
            accept={
              adForm.adMediaType === "video"
                ? "video/*"
                : adForm.adMediaType === "image"
                ? "image/*"
                : "image/*,video/*"
            }
            onChange={(e) => {
              const files = e.target.files;
              if (!files) return;
              const fileArray = Array.from(files);

              const images = fileArray.filter((f) => f.type.startsWith("image/"));
              const videos = fileArray.filter((f) => f.type.startsWith("video/"));

              if (adForm.adMediaType === "image") {
                if (videos.length > 0) {
                  showAppleAlert("Only images are allowed for this type.", "warning");
                  e.target.value = "";
                  return;
                }
                if (images.length > 4) {
                  showAppleAlert("You can select up to 4 images only.", "warning");
                  e.target.value = "";
                  return;
                }
              } else if (adForm.adMediaType === "video") {
                if (images.length > 0) {
                  showAppleAlert("Only videos are allowed for this type.", "warning");
                  e.target.value = "";
                  return;
                }
                if (videos.length > 1) {
                  showAppleAlert("You can select only 1 video.", "warning");
                  e.target.value = "";
                  return;
                }
              } else if (adForm.adMediaType === "mixed") {
                if (videos.length > 1) {
                  showAppleAlert("You can select at most 1 video.", "warning");
                  e.target.value = "";
                  return;
                }
                if (images.length > 3) {
                  showAppleAlert("You can select at most 3 images.", "warning");
                  e.target.value = "";
                  return;
                }
                if (images.length + videos.length > 4) {
                  showAppleAlert("Total number of files cannot exceed 4.", "warning");
                  e.target.value = "";
                  return;
                }
              }

              setAdFormFiles(fileArray);
            }}
            className={styles.adminCls_58}
          />
          {adFormFiles.length > 0 && (
            <div className={styles.adminCls_59}>
              Selected: {adFormFiles.map((f) => f.name).join(", ")}
            </div>
          )}
        </div>
      )}

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>
          Targeting Industry (Optional — leave empty for broad reach)
        </label>
        <div className={styles.optionsGrid}>
          {industriesList.map((ind) => (
            <label key={ind} className={styles.optionLabel}>
              <input
                type="checkbox"
                checked={adForm.industry.includes(ind)}
                onChange={() => toggleIndustryFormSelection(ind)}
              />
              <span>{ind}</span>
            </label>
          ))}
        </div>
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>
          Targeting Interests (Optional — leave empty for broad reach)
        </label>
        <div className={styles.optionsGrid}>
          {interestsList.map((int) => (
            <label key={int} className={styles.optionLabel}>
              <input
                type="checkbox"
                checked={adForm.interest.includes(int)}
                onChange={() => toggleInterestFormSelection(int)}
              />
              <span>{int}</span>
            </label>
          ))}
        </div>
      </div>

      <div className={styles.gridTwoCol}>
        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Target Impressions</label>
          <input
            type="number"
            required
            min="10"
            value={adForm.impressions}
            onChange={(e) =>
              setAdForm({ ...adForm, impressions: parseInt(e.target.value, 10) || 0 })
            }
            className={styles.inputField}
          />
        </div>

        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Campaign Days</label>
          <input
            type="number"
            required
            min="1"
            max="365"
            value={adForm.campaignDays}
            onChange={(e) =>
              setAdForm({ ...adForm, campaignDays: parseInt(e.target.value, 10) || 1 })
            }
            className={styles.inputField}
          />
        </div>
      </div>

      <div className={styles.gridTwoCol}>
        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Frequency Cap (Views per User)</label>
          <select
            value={adForm.userFrequencyCap}
            onChange={(e) =>
              setAdForm({ ...adForm, userFrequencyCap: parseInt(e.target.value, 10) || 1 })
            }
            className={styles.selectField}
          >
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((val) => (
              <option key={val} value={val}>
                {val} view(s)
              </option>
            ))}
          </select>
        </div>

        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Cost / Budget (₦)</label>
          <input
            type="text"
            disabled
            value="₦0 (Free Admin Direct Post)"
            className={`${styles.inputField} ${styles.adminCls_60}`}
          />
        </div>
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>
          {isPlainAd ? "Announcement Copy" : "Ad Copy / Caption"}
        </label>
        <textarea
          required
          rows={4}
          placeholder={
            isPlainAd
              ? "Write your platform announcement..."
              : "Write your branded ad copy..."
          }
          value={adForm.adContent}
          onChange={(e) => setAdForm({ ...adForm, adContent: e.target.value })}
          className={styles.textareaField}
        />
      </div>

      {!isPlainAd && (
        <DirectAdBrandedCtasAndPoll adForm={adForm} setAdForm={setAdForm} />
      )}

      <BehavioralTargetingSection
        title="Behavioral & Advertiser Targeting (Optional)"
        selectedSegments={adForm.targetBehaviorSegments || []}
        onToggleSegment={(segId) =>
          setAdForm((prev) => {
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
          setAdForm((prev) => ({
            ...prev,
            targetBehaviorSegments: [],
            targetUserEmails: "",
          }))
        }
        targetUserEmails={adForm.targetUserEmails || ""}
        onChangeTargetUserEmails={(val) =>
          setAdForm((prev) => ({ ...prev, targetUserEmails: val }))
        }
      />

      <Button
        type="submit"
        variant="primary"
        size="lg"
        loading={uploading}
        disabled={uploading}
      >
        {isPlainAd
          ? "Publish Plain Announcement (Free)"
          : "Publish Branded Platform Ad (Free)"}
      </Button>
    </form>
  );
}

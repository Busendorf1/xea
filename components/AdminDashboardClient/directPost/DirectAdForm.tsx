"use client";

import React from "react";
import { Megaphone } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "../adminStyles";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { BehavioralTargetingSection } from "./BehavioralTargetingSection";
import {
  DirectAdBrandIdentityBox,
  DirectAdBrandedCtasAndPoll,
} from "./DirectAdBrandedSections";
import type { DirectAdFormState } from "./types";

const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50MB per video (matches Supabase Storage bucket limit)
const MAX_VIDEO_DURATION_SECONDS = 180; // 3 minutes

const isImageFile = (f: File) =>
  f.type.startsWith("image/") || /\.(jpg|jpeg|png|webp|gif|svg)$/i.test(f.name);

const isVideoFile = (f: File) =>
  f.type.startsWith("video/") || /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(f.name);

async function checkVideoDuration(file: File): Promise<{ ok: boolean; reason?: string }> {
  try {
    return await new Promise<{ ok: boolean; reason?: string }>((resolve) => {
      const videoEl = document.createElement("video");
      videoEl.preload = "metadata";
      const objectUrl = URL.createObjectURL(file);
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        videoEl.onloadedmetadata = null;
        videoEl.onerror = null;
        videoEl.removeAttribute("src");
        try {
          videoEl.load();
        } catch {}
        URL.revokeObjectURL(objectUrl);
      };
      const finish = (result: { ok: boolean; reason?: string }) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish({
          ok: false,
          reason: `Could not verify duration for ${file.name}. Please upload a valid video of 3 minutes (180s) or less.`,
        });
      }, 8000);

      videoEl.onloadedmetadata = () => {
        if (!Number.isFinite(videoEl.duration) || videoEl.duration <= 0) {
          finish({
            ok: false,
            reason: `Could not verify duration for ${file.name}. Please select a valid video file.`,
          });
          return;
        }
        if (videoEl.duration > MAX_VIDEO_DURATION_SECONDS) {
          finish({
            ok: false,
            reason: `Video ${file.name} exceeds the 3-minute (180 seconds) maximum duration.`,
          });
          return;
        }
        finish({ ok: true });
      };
      videoEl.onerror = () => {
        finish({
          ok: false,
          reason: `Unable to read video metadata for ${file.name}. Please use MP4 or MOV up to 180 seconds.`,
        });
      };
      videoEl.src = objectUrl;
    });
  } catch {
    return {
      ok: false,
      reason: `Could not verify duration for ${file.name}.`,
    };
  }
}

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
  const fileValidationSeqRef = React.useRef(0);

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
              <strong>Notice / Broadcast (Plain)</strong>
            </div>
            <span className={styles.postStyleCardDesc}>
              No brand name, logo, username, CTA, poll, &ldquo;Ad&rdquo; badge, 3-dots menu, or earn/seen/mutual button.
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
              
              <strong>Branded Platform Advert</strong>
            </div>
            <span className={styles.postStyleCardDesc}>
              Custom brand name (fallback: Paayh) &amp; logo, full CTAs, links &amp; Poll — no earn, seen, or mutual button.
            </span>
          </button>
        </div>
      </div>

      <div className={styles.directStyleNoticeBanner}>
        {isPlainAd ? (
          <span>
            <strong>Notice / Broadcast active:</strong> Brand name, logo, CTA links, poll options, and earn/seen/mutual buttons are stripped automatically so viewers see a clean notice card.
          </span>
        ) : (
          <span>
            <strong>Branded Platform Advert active:</strong> Uses your custom brand name (falls back to <strong>Paayh</strong> if blank) &amp; logo with all CTAs/links/polls enabled and no earn, seen, or mutual button.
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
              fileValidationSeqRef.current += 1;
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
            onChange={async (e) => {
              const inputEl = e.target;
              const files = inputEl.files;
              if (!files) return;
              const seq = ++fileValidationSeqRef.current;
              const fileArray = Array.from(files);

              const images = fileArray.filter(isImageFile);
              const videos = fileArray.filter(isVideoFile);

              const rejectSelection = (msg: string) => {
                showAppleAlert(msg, "warning");
                inputEl.value = "";
                setAdFormFiles([]);
              };

              if (adForm.adMediaType === "image") {
                if (videos.length > 0) {
                  rejectSelection("Only images are allowed for this type.");
                  return;
                }
                if (images.length > 4) {
                  rejectSelection("You can select up to 4 images only.");
                  return;
                }
              } else if (adForm.adMediaType === "video") {
                if (images.length > 0) {
                  rejectSelection("Only videos are allowed for this type.");
                  return;
                }
                if (videos.length > 1) {
                  rejectSelection("You can select only 1 video.");
                  return;
                }
              } else if (adForm.adMediaType === "mixed") {
                if (videos.length > 1) {
                  rejectSelection("You can select at most 1 video.");
                  return;
                }
                if (images.length > 3) {
                  rejectSelection("You can select at most 3 images.");
                  return;
                }
                if (images.length + videos.length > 4) {
                  rejectSelection("Total number of files cannot exceed 4.");
                  return;
                }
              }

              for (const vid of videos) {
                if (vid.size > MAX_VIDEO_BYTES) {
                  rejectSelection(`Video ${vid.name} exceeds the 50 MB maximum file size.`);
                  return;
                }
                const durationCheck = await checkVideoDuration(vid);
                if (fileValidationSeqRef.current !== seq) return;
                if (!durationCheck.ok) {
                  rejectSelection(durationCheck.reason || `Invalid video file: ${vid.name}.`);
                  return;
                }
              }

              if (fileValidationSeqRef.current !== seq) return;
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
          <label className={styles.formLabel}>Scheduled Start (Optional)</label>
          <input
            type="datetime-local"
            value={adForm.scheduledStartAt || ""}
            onChange={(e) =>
              setAdForm({ ...adForm, scheduledStartAt: e.target.value })
            }
            className={styles.inputField}
          />
        </div>

        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Scheduled End (Optional)</label>
          <input
            type="datetime-local"
            min={adForm.scheduledStartAt || undefined}
            value={adForm.scheduledEndAt || ""}
            onChange={(e) =>
              setAdForm({ ...adForm, scheduledEndAt: e.target.value })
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

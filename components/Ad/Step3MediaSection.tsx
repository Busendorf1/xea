"use client";

import React from "react";
import { FileText, Image as ImageIcon, Video, Layers } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { AdFormSelections, AdMediaType } from "./types";
import styles from "./page.module.css";
import step3Styles from "./Step3Creative.module.css";

interface Step3MediaSectionProps {
  formSelections: AdFormSelections;
  setFormSelections: React.Dispatch<React.SetStateAction<AdFormSelections>>;
}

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
      const timer = setTimeout(() => {
        URL.revokeObjectURL(objectUrl);
        resolve({
          ok: false,
          reason: `Could not verify duration for ${file.name}. Please upload a valid video of 3 minutes (180s) or less.`,
        });
      }, 8000);

      videoEl.onloadedmetadata = () => {
        clearTimeout(timer);
        URL.revokeObjectURL(objectUrl);
        if (!Number.isFinite(videoEl.duration) || videoEl.duration <= 0) {
          resolve({
            ok: false,
            reason: `Could not verify duration for ${file.name}. Please select a valid video file.`,
          });
          return;
        }
        if (videoEl.duration > MAX_VIDEO_DURATION_SECONDS) {
          resolve({
            ok: false,
            reason: `Video ${file.name} exceeds the 3-minute (180 seconds) maximum duration.`,
          });
          return;
        }
        resolve({ ok: true });
      };
      videoEl.onerror = () => {
        clearTimeout(timer);
        URL.revokeObjectURL(objectUrl);
        resolve({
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

export default function Step3MediaSection({
  formSelections,
  setFormSelections,
}: Step3MediaSectionProps) {
  const { t } = useI18n();
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const newlyPicked = Array.from(files);
    const combinedFiles = [...formSelections.adMediaFiles, ...newlyPicked];

    const images = combinedFiles.filter(isImageFile);
    const videos = combinedFiles.filter(isVideoFile);

    if (combinedFiles.length > 4) {
      showAppleAlert("Total media files cannot exceed 4 combinations.", "warning");
      e.target.value = "";
      return;
    }

    if (formSelections.adMediaType === "image") {
      if (videos.length > 0) {
        showAppleAlert(
          "Only images are allowed for Image(s) mode. Switch to Mixed Media to combine images and videos.",
          "warning"
        );
        e.target.value = "";
        return;
      }
      if (images.length > 4) {
        showAppleAlert("You can select up to 4 images only.", "warning");
        e.target.value = "";
        return;
      }
    } else if (formSelections.adMediaType === "video") {
      if (images.length > 0) {
        showAppleAlert(
          "Only videos are allowed for Video(s) mode. Switch to Mixed Media to combine images and videos.",
          "warning"
        );
        e.target.value = "";
        return;
      }
      if (videos.length > 2) {
        showAppleAlert("You can upload at most 2 videos (up to 3 minutes / 180 seconds each).", "warning");
        e.target.value = "";
        return;
      }
    } else if (formSelections.adMediaType === "mixed") {
      if (videos.length > 2) {
        showAppleAlert("You can upload at most 2 videos (up to 3 minutes / 180 seconds each).", "warning");
        e.target.value = "";
        return;
      }
      if (images.length > 3) {
        showAppleAlert(
          "In Mixed Media mode, you can select at most 3 images (with 1 video) or 2 images (with 2 videos), up to 4 files total.",
          "warning"
        );
        e.target.value = "";
        return;
      }
      if (images.length + videos.length > 4) {
        showAppleAlert(
          "Total number of media files cannot exceed 4 (e.g., 1 img + 2 vid, 2 img + 1 vid, 2 img + 2 vid, or 3 img + 1 vid).",
          "warning"
        );
        e.target.value = "";
        return;
      }
    }

    for (const file of newlyPicked) {
      if (isImageFile(file)) {
        if (file.size > 5 * 1024 * 1024) {
          showAppleAlert(`Image ${file.name} exceeds 5MB limit.`, "warning");
          e.target.value = "";
          return;
        }
      } else if (isVideoFile(file)) {
        if (file.size > MAX_VIDEO_BYTES) {
          showAppleAlert(`Video ${file.name} exceeds 50MB limit.`, "warning");
          e.target.value = "";
          return;
        }
        const durationCheck = await checkVideoDuration(file);
        if (!durationCheck.ok) {
          showAppleAlert(durationCheck.reason || `Video ${file.name} must be 3 minutes (180 seconds) or less.`, "warning");
          e.target.value = "";
          return;
        }
      }
    }

    setFormSelections((prev) => ({
      ...prev,
      adMediaFiles: combinedFiles,
    }));
    e.target.value = "";
  };

  const mediaFormats = [
    {
      value: "text",
      title: t("ad.textOnly", "Text Only"),
      badge: t("ad.mediaTextBadge", "Up to 1,500 Words"),
      desc: t("ad.mediaTextDesc", "Up to 1,500 words with full reader."),
      icon: <FileText size={15} color="var(--foreground)" />,
    },
    {
      value: "image",
      title: t("ad.images", "Image(s)"),
      badge: t("ad.mediaImgBadge", "Up to 4 Photos"),
      desc: t("ad.mediaImgDesc", "1–4 photos (JPG, PNG · max 5MB)."),
      icon: <ImageIcon size={15} color="var(--foreground)" />,
    },
    {
      value: "video",
      title: t("ad.videos", "Video(s)"),
      badge: t("ad.mediaVidBadge", "1–2 Videos (≤3m)"),
      desc: t("ad.mediaVidDesc", "1–2 videos (MP4, MOV · max 180s / 50MB)."),
      icon: <Video size={15} color="var(--foreground)" />,
    },
    {
      value: "mixed",
      title: t("ad.mixedMedia", "Mixed Media"),
      badge: t("ad.mediaMixBadge", "Max 4 (≤2 Videos)"),
      desc: t("ad.mediaMixDesc", "Up to 4 files (max 2 videos)."),
      icon: <Layers size={15} color="var(--foreground)" />,
    },
  ];

  return (
    <div className={styles.modernSectionCard}>
      <div className={styles.modernSectionHeader}>
        <span className={styles.modernSectionTitle}>{t("ad.mediaAssets", "Media Assets")}</span>
        <span className={styles.modernSectionBadge}>
          {formSelections.adMediaType ? formSelections.adMediaType.toUpperCase() : t("ad.selectFormat", "Select Format")}
        </span>
      </div>
      <div className={styles.modernSectionBody}>
        <div className={styles.formGroup}>
          <div className={step3Styles.mediaTypeGrid}>
            {mediaFormats.map((format) => {
              const isSelected = formSelections.adMediaType === format.value;
              return (
                <div
                  key={format.value}
                  onClick={() =>
                    setFormSelections((prev) => ({
                      ...prev,
                      adMediaType: format.value as AdMediaType,
                      adMediaFiles: [],
                    }))
                  }
                  className={`${step3Styles.mediaTypeCard} ${isSelected ? step3Styles.mediaTypeCardActive : ""}`}
                >
                  <div className={step3Styles.mediaTypeCardHeader}>
                    <div className={step3Styles.mediaTypeCardIcon}>{format.icon}</div>
                    <span className={step3Styles.mediaTypeCardBadge}>{format.badge}</span>
                  </div>
                  <h4 className={step3Styles.mediaTypeCardTitle}>{format.title}</h4>
                  <p className={step3Styles.mediaTypeCardDesc}>{format.desc}</p>
                </div>
              );
            })}
          </div>
        </div>

        {formSelections.adMediaType && formSelections.adMediaType !== "text" && (
          <div className={styles.formGroup}>
            <label className={styles.fieldLabelBold}>
              {t("ad.uploadFiles", "Upload Files")}{" "}
              <span className={styles.charCount}>
                {formatUiTemplate(
                  t("ad.uploadHint", "({count}/4 selected • max 2 videos, up to 3 mins / 180s each)"),
                  { count: formSelections.adMediaFiles.length }
                )}
              </span>
            </label>
            <input
              type="file"
              multiple
              accept={
                formSelections.adMediaType === "video"
                  ? "video/*"
                  : formSelections.adMediaType === "image"
                  ? "image/*"
                  : "image/*,video/*"
              }
              onChange={handleFileChange}
              className={styles.inputBox}
            />
            {formSelections.adMediaFiles.length > 0 && (
              <div className={`${step3Styles.selectedFilesHint} ${step3Styles.selectedFilesRow}`}>
                {formSelections.adMediaFiles.map((f, idx) => {
                  const isVid = isVideoFile(f);
                  return (
                    <span
                      key={`${f.name}-${idx}`}
                      className={step3Styles.selectedFileChip}
                    >
                      <span className={step3Styles.selectedFileChipKind}>
                        {isVid ? <Video size={13} /> : <ImageIcon size={13} />}
                        {isVid ? "Video:" : "Image:"}
                      </span>{" "}
                      {f.name}
                      <button
                        type="button"
                        onClick={() =>
                          setFormSelections((prev) => ({
                            ...prev,
                            adMediaFiles: prev.adMediaFiles.filter((_, i) => i !== idx),
                          }))
                        }
                        className={step3Styles.selectedFileRemoveBtn}
                        title={t("form.removeFile", "Remove file")}
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
                {formSelections.adMediaFiles.length > 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      setFormSelections((prev) => ({
                        ...prev,
                        adMediaFiles: [],
                      }))
                    }
                    className={step3Styles.clearAllFilesBtn}
                  >
                    {t("form.clearAll", "Clear all")}
                  </button>
                )}
              </div>
            )}
            {formSelections.existingMedia && formSelections.adMediaFiles.length === 0 && (
              <div className={step3Styles.selectedFilesHint}>
                {t(
                  "ad.existingMediaKept",
                  "Current campaign media preserved. Choose new file(s) above if you wish to replace it."
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

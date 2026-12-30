"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Image as ImageIcon, Video, Layers, UploadCloud, X } from "lucide-react";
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
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const filePreviews = useMemo(() => {
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return formSelections.adMediaFiles.map(() => "");
    }
    return formSelections.adMediaFiles.map((f) => URL.createObjectURL(f));
  }, [formSelections.adMediaFiles]);

  useEffect(() => {
    return () => {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        filePreviews.forEach((url) => {
          if (url) URL.revokeObjectURL(url);
        });
      }
    };
  }, [filePreviews]);

  const existingMediaUrls = useMemo(() => {
    if (!formSelections.existingMedia || formSelections.existingMedia.toLowerCase() === "text") {
      return [];
    }
    return formSelections.existingMedia
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }, [formSelections.existingMedia]);

  const processSelectedFiles = async (newlyPicked: File[]): Promise<boolean> => {
    if (!newlyPicked.length) return false;
    const combinedFiles = [...formSelections.adMediaFiles, ...newlyPicked];

    const images = combinedFiles.filter(isImageFile);
    const videos = combinedFiles.filter(isVideoFile);

    if (combinedFiles.length > 4) {
      showAppleAlert("Total media files cannot exceed 4 combinations.", "warning");
      return false;
    }

    if (formSelections.adMediaType === "image") {
      if (videos.length > 0) {
        showAppleAlert(
          "Only images are allowed for Image(s) mode. Switch to Mixed Media to combine images and videos.",
          "warning"
        );
        return false;
      }
      if (images.length > 4) {
        showAppleAlert("You can select up to 4 images only.", "warning");
        return false;
      }
    } else if (formSelections.adMediaType === "video") {
      if (images.length > 0) {
        showAppleAlert(
          "Only videos are allowed for Video(s) mode. Switch to Mixed Media to combine images and videos.",
          "warning"
        );
        return false;
      }
      if (videos.length > 2) {
        showAppleAlert("You can upload at most 2 videos (up to 3 minutes / 180 seconds each).", "warning");
        return false;
      }
    } else if (formSelections.adMediaType === "mixed") {
      if (videos.length > 2) {
        showAppleAlert("You can upload at most 2 videos (up to 3 minutes / 180 seconds each).", "warning");
        return false;
      }
      if (images.length > 3) {
        showAppleAlert(
          "In Mixed Media mode, you can select at most 3 images (with 1 video) or 2 images (with 2 videos), up to 4 files total.",
          "warning"
        );
        return false;
      }
      if (images.length + videos.length > 4) {
        showAppleAlert(
          "Total number of media files cannot exceed 4 (e.g., 1 img + 2 vid, 2 img + 1 vid, 2 img + 2 vid, or 3 img + 1 vid).",
          "warning"
        );
        return false;
      }
    }

    for (const file of newlyPicked) {
      if (isImageFile(file)) {
        if (file.size > 5 * 1024 * 1024) {
          showAppleAlert(`Image ${file.name} exceeds 5MB limit.`, "warning");
          return false;
        }
      } else if (isVideoFile(file)) {
        if (file.size > MAX_VIDEO_BYTES) {
          showAppleAlert(`Video ${file.name} exceeds 50MB limit.`, "warning");
          return false;
        }
        const durationCheck = await checkVideoDuration(file);
        if (!durationCheck.ok) {
          showAppleAlert(
            durationCheck.reason || `Video ${file.name} must be 3 minutes (180 seconds) or less.`,
            "warning"
          );
          return false;
        }
      }
    }

    setFormSelections((prev) => ({
      ...prev,
      adMediaFiles: combinedFiles,
    }));
    return true;
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    await processSelectedFiles(Array.from(files));
    e.target.value = "";
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const dropped = Array.from(e.dataTransfer.files || []);
    await processSelectedFiles(dropped);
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
          <div
            className={step3Styles.mediaTypeGrid}
            role="radiogroup"
            aria-label={t("ad.selectFormat", "Select Media Format")}
          >
            {mediaFormats.map((format) => {
              const isSelected = formSelections.adMediaType === format.value;
              return (
                <button
                  key={format.value}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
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
                </button>
              );
            })}
          </div>
        </div>

        {formSelections.adMediaType && formSelections.adMediaType !== "text" && (
          <div className={styles.formGroup}>
            <div className={step3Styles.dropzoneLabelRow}>
              <label htmlFor="ad-media-file-input" className={styles.fieldLabelBold}>
                {t("ad.uploadFiles", "Upload Files")}
              </label>
              <span className={styles.charCount}>
                {formatUiTemplate(
                  t("ad.uploadHint", "({count}/4 selected • max 2 videos, up to 3 mins / 180s each)"),
                  { count: formSelections.adMediaFiles.length }
                )}
              </span>
            </div>

            <div
              className={`${step3Styles.dropzone} ${isDragging ? step3Styles.dropzoneDragging : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              aria-label="Drop media files or click to browse"
            >
              <UploadCloud size={20} className={step3Styles.dropzoneIcon} aria-hidden="true" />
              <div className={step3Styles.dropzoneText}>
                <span className={step3Styles.dropzonePrimary}>
                  {isDragging ? "Drop files to attach" : "Click to upload or drag & drop"}
                </span>
                <span className={step3Styles.dropzoneHint}>
                  {formSelections.adMediaType === "video"
                    ? "MP4 or MOV · up to 2 videos (max 180s / 50MB each)"
                    : formSelections.adMediaType === "image"
                    ? "JPG, PNG, or WebP · up to 4 images (max 5MB each)"
                    : "Up to 4 files · max 2 videos (180s / 50MB) + images (5MB)"}
                </span>
              </div>
              <input
                ref={fileInputRef}
                id="ad-media-file-input"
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
                className={step3Styles.hiddenFileInput}
                onClick={(e) => e.stopPropagation()}
              />
            </div>

            {formSelections.adMediaFiles.length > 0 && (
              <>
                <div className={step3Styles.thumbGrid}>
                  {formSelections.adMediaFiles.map((f, idx) => {
                    const isVid = isVideoFile(f);
                    const url = filePreviews[idx];
                    return (
                      <div key={`${f.name}-${idx}`} className={step3Styles.thumbCard}>
                        {url ? (
                          isVid ? (
                            <video
                              src={url}
                              muted
                              playsInline
                              className={step3Styles.thumbMedia}
                            />
                          ) : (
                            <img
                              src={url}
                              alt={f.name}
                              className={step3Styles.thumbMedia}
                            />
                          )
                        ) : (
                          <div className={step3Styles.thumbFallback}>
                            {isVid ? <Video size={18} /> : <ImageIcon size={18} />}
                          </div>
                        )}
                        <span className={step3Styles.thumbKindBadge}>
                          {isVid ? "VID" : "IMG"}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setFormSelections((prev) => ({
                              ...prev,
                              adMediaFiles: prev.adMediaFiles.filter((_, i) => i !== idx),
                            }))
                          }
                          className={step3Styles.thumbRemoveBtn}
                          aria-label={`Remove ${f.name}`}
                          title={t("form.removeFile", "Remove file")}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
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
              </>
            )}

            {existingMediaUrls.length > 0 && formSelections.adMediaFiles.length === 0 && (
              <div className={step3Styles.existingMediaWrap}>
                <div className={step3Styles.thumbGrid}>
                  {existingMediaUrls.map((url, idx) => {
                    const isVid = /\.(mp4|webm|mov|m3u8)(\?|$)/i.test(url);
                    return (
                      <div key={`existing-${idx}`} className={step3Styles.thumbCard}>
                        {isVid ? (
                          <video src={url} muted playsInline className={step3Styles.thumbMedia} />
                        ) : (
                          <img src={url} alt={`Existing media ${idx + 1}`} className={step3Styles.thumbMedia} />
                        )}
                        <span className={step3Styles.thumbKindBadge}>{isVid ? "VID" : "IMG"}</span>
                      </div>
                    );
                  })}
                </div>
                <div className={step3Styles.selectedFilesHint}>
                  {t(
                    "ad.existingMediaKept",
                    "Current campaign media preserved. Choose new file(s) above if you wish to replace it."
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

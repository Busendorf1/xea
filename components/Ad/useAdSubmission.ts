"use client";

import { useState, useRef, useEffect } from "react";
import supabase from "@/lib/utils/db";
import { resizeImageToMax1080p, compressVideoIfHeavy } from "@/lib/utils/mediaOptimizer";
import { clearUserCampaignsCache } from "@/lib/campaignsClient";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { NoticeModalData } from "@/components/MyAds/NoticeModal";
import { sanitizeAdCtasForCategory } from "@/lib/ads/ctaRestrictions";
import {
  AUTO_BROADEN_REQUIRED_MESSAGE,
  isAutoBroadenDeclined,
  normalizeSavedAudienceSpec,
} from "@/lib/ads/savedAudience";
import { normalizePhoneToE164 } from "@/lib/utils/phoneFormat";
import type { UserAdCreditRecord } from "@/lib/ads/adCredits";
import { AdFormSelections, Session } from "./types";
import {
  AD_DRAFT_STORAGE_PREFIX,
  LEGACY_AD_DRAFT_KEY,
  clearDraftMediaFiles,
  getScopedMediaId,
  removeScopedJsonDraft,
} from "../../lib/utils/composerDraftStorage";

export interface UseAdSubmissionProps {
  session: Session | null;
  isAdmin: boolean;
  editingId: string | null;
  isDeliveringActive: boolean;
  savedAudienceVisible?: boolean;
  originalTotalCost: number;
  formSelections: AdFormSelections;
  adType: string;
  isBiddingEnabled: boolean;
  bidPrice: number;
  isAiContent: boolean;
  paymentMethod: "card" | "wallet";
  userProfile: {
    balance: number;
    mutual_count?: number;
    mutuals?: string[];
  } | null;
  agreedToPolicy: boolean;
  canPublish?: boolean;
  checkingCapacity?: boolean;
  calculateTotalCost: () => number;
  calculateTotalCostPerImpression: () => number;
  formatCurrency: (amount: number | string) => string;
  onDraftClear?: () => void;
  adCredit?: UserAdCreditRecord | null;
}

/**
 * Parses comma-formatted price strings safely (e.g. "1,500" -> 1500, "25,000" -> 25000).
 * Rejects malformed or negative strings instead of truncating via parseFloat("1,500") -> 1.
 */
export function parseFormattedProductPrice(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/^[\u20a6$]\s*/, "")
    .replace(/,/g, "")
    .replace(/\s+/g, "");
  if (!cleaned || !/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function stableHashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${input.length}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function computeAdSubmissionIntentSig(params: {
  editingId: string | null;
  adType: string;
  totalCost: number;
  costPerImpression: number;
  isBiddingEnabled: boolean;
  bidPrice: number;
  isAiContent: boolean;
  paymentMethod: "card" | "wallet";
  formSelections: AdFormSelections;
}): string {
  const { formSelections: f } = params;
  const filesMeta = Array.isArray(f.adMediaFiles)
    ? f.adMediaFiles.map((file) => ({
        name: file?.name || "",
        size: Number(file?.size || 0),
        type: file?.type || "",
        lastModified: Number((file as File)?.lastModified || 0),
      }))
    : [];
  const canonical = JSON.stringify({
    editingId: params.editingId || "new",
    adType: params.adType || "",
    totalCost: params.totalCost,
    costPerImpression: params.costPerImpression,
    isBiddingEnabled: Boolean(params.isBiddingEnabled),
    bidPrice: params.isBiddingEnabled ? params.bidPrice : null,
    isAiContent: Boolean(params.isAiContent),
    paymentMethod: params.paymentMethod,
    adContent: f.adContent || "",
    impressions: f.impressions,
    campaignDays: f.campaignDays,
    userFrequencyCap: f.userFrequencyCap,
    scheduledStartAt: f.scheduledStartAt || null,
    targetingAll: Boolean(f.targetingAll),
    country: f.country || null,
    state: f.state || null,
    province: f.province || null,
    targetLocations: f.targetLocations || [],
    gender: f.gender || null,
    ageRange: f.ageRange || [],
    employmentStatus: f.employmentStatus || null,
    industry: f.industry || [],
    interest: f.interest || [],
    lifestyle: f.lifestyle || [],
    behavior: f.behavior || [],
    personality: f.personality || [],
    adMediaType: f.adMediaType || "",
    existingMedia: f.existingMedia || null,
    filesMeta,
    adActionButtons: f.adActionButtons || [],
    actionDetails: f.actionDetails || {},
    pollQuestion: f.pollQuestion || null,
    pollOptions: f.pollOptions || [],
    productName: f.productName || null,
    productPrice: f.productPrice || null,
    productCtaType: f.productCtaType || null,
    productCtaLink: f.productCtaLink || null,
    displayMutualButton: f.displayMutualButton ?? true,
    allowBookmark: f.allowBookmark !== false,
    customSponsorName: f.customSponsorName || null,
    customSponsorHandle: f.customSponsorHandle || null,
    retargetSpec: f.retargetSpec || null,
  });
  return `ad_${stableHashString(canonical)}`;
}

export function useAdSubmission({
  session,
  isAdmin,
  editingId,
  isDeliveringActive,
  savedAudienceVisible = true,
  originalTotalCost,
  formSelections,
  adType,
  isBiddingEnabled,
  bidPrice,
  isAiContent,
  paymentMethod,
  userProfile,
  agreedToPolicy,
  canPublish = true,
  checkingCapacity = false,
  calculateTotalCost,
  calculateTotalCostPerImpression,
  formatCurrency,
  onDraftClear,
  adCredit = null,
}: UseAdSubmissionProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [stepError, setStepError] = useState("");
  const [noticeModal, setNoticeModal] = useState<NoticeModalData | null>(null);
  const [pendingLimitReached, setPendingLimitReached] = useState(false);
  const inFlightRef = useRef(false);
  const idempotencyRef = useRef<{ sig: string; key: string } | null>(null);
  const redirectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, []);

  const handleInitiateSubmit = () => {
    if (isSubmitting || inFlightRef.current) return;
    setStepError("");
    if (!session || !session.user?.email) {
      setStepError("User not authenticated. Please log in.");
      return;
    }

    if ((isDeliveringActive || savedAudienceVisible) && isAutoBroadenDeclined(formSelections.retargetSpec)) {
      setStepError(AUTO_BROADEN_REQUIRED_MESSAGE);
      return;
    }

    if (!isAdmin && checkingCapacity) {
      setStepError("Checking audience availability. Please wait a moment.");
      return;
    }

    if (!isAdmin && !canPublish) {
      setStepError("Broaden your targeting or increase frequency per viewer to proceed.");
      return;
    }

    if (!agreedToPolicy) {
      setStepError("Please confirm your agreement to Paayh's Advertising Guidelines and Terms of Service.");
      return;
    }

    const currentTotalCost = calculateTotalCost();
    if (isDeliveringActive && currentTotalCost < originalTotalCost) {
      setNoticeModal({
        title: "Budget Reduction Notice",
        message: `You are reducing your campaign budget from ${formatCurrency(originalTotalCost)} to ${formatCurrency(currentTotalCost)}. Because advertising payments are strictly non-refundable, reducing your budget will not result in a refund of previously paid funds. Your campaign will continue delivering under the updated settings until complete, after which it will be archived.`,
        confirmText: "Proceed",
        cancelText: "Not Now",
        onConfirm: async () => {
          setNoticeModal(null);
          await submitAd();
        },
      });
      return;
    }

    submitAd();
  };

  const submitAd = async () => {
    if (isSubmitting || inFlightRef.current) return;
    setStepError("");
    if (!session || !session.user?.email) {
      setStepError("User not authenticated. Please log in.");
      return;
    }

    if ((isDeliveringActive || savedAudienceVisible) && isAutoBroadenDeclined(formSelections.retargetSpec)) {
      setStepError(AUTO_BROADEN_REQUIRED_MESSAGE);
      return;
    }

    if (!isAdmin && checkingCapacity) {
      setStepError("Checking audience availability. Please wait a moment.");
      return;
    }

    if (!isAdmin && !canPublish) {
      setStepError("Broaden your targeting or increase frequency per viewer to proceed.");
      return;
    }

    const adId = editingId || crypto.randomUUID();
    const costPerImpression = calculateTotalCostPerImpression();
    const totalCost = calculateTotalCost();

    if (!isAdmin && paymentMethod === "wallet" && userProfile && userProfile.balance < totalCost) {
      setStepError("Insufficient fund");
      return;
    }

    inFlightRef.current = true;
    setIsSubmitting(true);
    const effectiveRetargetSpec =
      isDeliveringActive || savedAudienceVisible
        ? normalizeSavedAudienceSpec(formSelections.retargetSpec)
        : null;
    const intentSig = computeAdSubmissionIntentSig({
      editingId,
      adType,
      totalCost,
      costPerImpression,
      isBiddingEnabled,
      bidPrice,
      isAiContent,
      paymentMethod,
      formSelections:
        effectiveRetargetSpec === (formSelections.retargetSpec ?? null)
          ? formSelections
          : { ...formSelections, retargetSpec: effectiveRetargetSpec },
    });
    if (!idempotencyRef.current || idempotencyRef.current.sig !== intentSig) {
      idempotencyRef.current = { sig: intentSig, key: `ad_sub_${crypto.randomUUID()}` };
    }
    const idempotencyKey = idempotencyRef.current.key;
    try {
      let mediaUrlString: string | null = formSelections.existingMedia || null;

      if (formSelections.adMediaFiles && formSelections.adMediaFiles.length > 0) {
        const uploadPromises = formSelections.adMediaFiles.map(async (file, i) => {
          const sanitizedFileName = file.name.replace(/[^\w.-]/g, "_");
          const uniqueFileName = `${adId}_${i}_${sanitizedFileName}`;
          const isVid = file.type.startsWith("video/") || /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(file.name);

          let optimizedFile: File | Blob = file;
          if (!isVid && file instanceof File) {
            try {
              optimizedFile = await resizeImageToMax1080p(file);
            } catch (optErr) {
              console.warn("Image 1080p optimization notice:", optErr);
            }
          } else if (isVid) {
            if (file instanceof File) {
              try {
                optimizedFile = await compressVideoIfHeavy(file);
              } catch (vidOptErr) {
                console.warn("Video compression notice:", vidOptErr);
              }
            }

            // Videos > 4MB bypass Vercel's 4.5MB serverless body ceiling via direct presigned Storage upload
            const DIRECT_VIDEO_THRESHOLD_BYTES = 4 * 1024 * 1024;
            if (optimizedFile.size > DIRECT_VIDEO_THRESHOLD_BYTES) {
              const durationSeconds = await new Promise<number>((resolve) => {
                let settled = false;
                let objUrl: string | null = null;
                let timer: ReturnType<typeof setTimeout> | null = null;
                const finish = (dur: number) => {
                  if (settled) return;
                  settled = true;
                  if (timer !== null) clearTimeout(timer);
                  if (objUrl) {
                    try {
                      URL.revokeObjectURL(objUrl);
                    } catch {}
                  }
                  resolve(dur);
                };
                try {
                  objUrl = URL.createObjectURL(optimizedFile);
                  const probe = document.createElement("video");
                  probe.preload = "metadata";
                  timer = setTimeout(() => finish(0), 5000);
                  probe.onloadedmetadata = () => {
                    const dur = Number.isFinite(probe.duration) && probe.duration > 0 ? probe.duration : 1;
                    finish(dur);
                  };
                  probe.onerror = () => finish(0);
                  probe.src = objUrl;
                } catch {
                  finish(0);
                }
              });

              const signVidRes = await fetch("/api/campaigns/upload-video-url", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  bucket: "ad-media",
                  fileName: uniqueFileName,
                  contentType: file.type || undefined,
                  durationSeconds,
                  fileSizeBytes: optimizedFile.size,
                }),
              });
              const signVidJson = await signVidRes.json().catch(() => null);
              if (!signVidRes.ok || !signVidJson?.path || !signVidJson?.token || !signVidJson?.publicUrl) {
                throw new Error(
                  signVidJson?.error || "Video upload rejected (max 180 seconds, 50MB)."
                );
              }

              const { error: directVidErr } = await supabase.storage
                .from("ad-media")
                .uploadToSignedUrl(signVidJson.path, signVidJson.token, optimizedFile, {
                  cacheControl: "3600",
                  contentType: signVidJson.expectedContentType || file.type || "video/mp4",
                });
              if (directVidErr) {
                throw new Error(directVidErr.message || "Failed to upload video to storage.");
              }
              if (signVidJson.verificationRequired) {
                const verifyRes = await fetch("/api/campaigns/upload-video-url", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    action: "verify",
                    bucket: "ad-media",
                    path: signVidJson.path,
                  }),
                });
                const verifyJson = await verifyRes.json().catch(() => null);
                if (!verifyRes.ok || !verifyJson?.verified) {
                  throw new Error(
                    verifyJson?.error || "Uploaded video failed server verification (max 180 seconds, 50MB)."
                  );
                }
                return (verifyJson.publicUrl || signVidJson.publicUrl) as string;
              }
              return signVidJson.publicUrl as string;
            }

            // Small videos (<= 4MB): Server-enforced Fast-Start MP4 Remux, 180s Duration Gate & CDN Upload
            const videoFormData = new FormData();
            videoFormData.append("file", optimizedFile, uniqueFileName);
            videoFormData.append("bucket", "ad-media");
            const vidRes = await fetch("/api/campaigns/upload-video", {
              method: "POST",
              body: videoFormData,
            });
            const vidJson = await vidRes.json().catch(() => null);
            if (!vidRes.ok || !vidJson?.publicUrl) {
              throw new Error(
                vidJson?.error || "Video upload rejected (max 180 seconds, 50MB)."
              );
            }
            return vidJson.publicUrl as string;
          }

          const resolvedContentType = file.type || (isVid ? "video/mp4" : "image/jpeg");

          // 1. Prefer Enterprise Server-Signed Upload URL (zero anon-key bucket exposure & streamable Blob)
          try {
            const signRes = await fetch("/api/campaigns/upload-url", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ bucket: "ad-media", fileName: uniqueFileName }),
            });
            if (signRes.ok) {
              const signJson = await signRes.json();
              if (signJson?.path && signJson?.token) {
                const { error: signedUpErr } = await supabase.storage
                  .from("ad-media")
                  .uploadToSignedUrl(signJson.path, signJson.token, optimizedFile, {
                    cacheControl: "3600",
                    contentType: resolvedContentType,
                  });
                if (!signedUpErr && signJson.publicUrl) {
                  return signJson.publicUrl as string;
                }
              }
            }
          } catch {}

          // 2. Direct fallback upload (using streamable File/Blob directly without double ArrayBuffer RAM copy)
          const { error: uploadError } = await supabase.storage
            .from("ad-media")
            .upload(uniqueFileName, optimizedFile, {
              cacheControl: "3600",
              upsert: false,
              contentType: resolvedContentType,
            });

          if (uploadError) throw uploadError;

          const { data: publicUrlData } = supabase.storage.from("ad-media").getPublicUrl(uniqueFileName);

          return publicUrlData?.publicUrl || null;
        });

        const uploadedUrls = await Promise.all(uploadPromises);
        mediaUrlString = uploadedUrls.filter(Boolean).join(",");
      }

      const sanitizedCtas = sanitizeAdCtasForCategory(adType, {
        adActionButtons: formSelections.adActionButtons,
        actionDetails: { ...formSelections.actionDetails },
        productCtaType: formSelections.productCtaType,
        productCtaLink: formSelections.productCtaLink,
      });

      const hasPollCta = Array.isArray(sanitizedCtas.adActionButtons)
        ? sanitizedCtas.adActionButtons.includes("poll")
        : false;
      const cleanedPollQuestion = hasPollCta
        ? (formSelections.pollQuestion || "").trim()
        : null;
      const cleanedPollOptions = hasPollCta
        ? (formSelections.pollOptions || [])
            .map((opt) => String(opt || "").trim())
            .filter(Boolean)
            .slice(0, 5)
        : [];

    const useCreditNow = Boolean(adCredit && !editingId);
    const submitResponse = await fetch(useCreditNow ? "/api/ad-credits" : "/api/campaigns/submit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          ...(useCreditNow ? { creditId: adCredit!.id } : { editingId }),
          idempotencyKey,
          adData: {
            id: adId,
            adType,
            industry: formSelections.industry,
            interest: formSelections.interest,
            lifestyle: formSelections.lifestyle,
            behavior: formSelections.behavior,
            personality: formSelections.personality,
            ageRange: formSelections.ageRange,
            targetingAll: formSelections.targetingAll ?? false,
            impressions: formSelections.impressions,
            campaignDays: formSelections.campaignDays,
            scheduledStartAt: formSelections.scheduledStartAt || null,
            userFrequencyCap: formSelections.userFrequencyCap,
            country: formSelections.country || null,
            state: formSelections.state || null,
            province:
              formSelections.targetLocations && formSelections.targetLocations.length > 0
                ? formSelections.targetLocations.join("; ")
                : formSelections.province || null,
            targetLocations: formSelections.targetLocations || [],
            gender: formSelections.gender || null,
            employmentStatus: Array.isArray(formSelections.employmentStatus)
              ? formSelections.employmentStatus.join(", ")
              : formSelections.employmentStatus || null,
            adMediaType: formSelections.adMediaType,
            adMedia: mediaUrlString,
            ad_media: mediaUrlString,
            adContent: formSelections.adContent,
            adActionButtons: sanitizedCtas.adActionButtons,
            actionPhone: sanitizedCtas.actionDetails?.phone
              ? normalizePhoneToE164(sanitizedCtas.actionDetails.phone, formSelections.country) ||
                sanitizedCtas.actionDetails.phone
              : null,
            actionWhatsapp: sanitizedCtas.actionDetails?.whatsapp
              ? normalizePhoneToE164(sanitizedCtas.actionDetails.whatsapp, formSelections.country) ||
                sanitizedCtas.actionDetails.whatsapp
              : null,
            actionWebsite: sanitizedCtas.actionDetails?.website || null,
            actionEmail: sanitizedCtas.actionDetails?.email || null,
            actionIos: sanitizedCtas.actionDetails?.ios || null,
            actionAndroid: sanitizedCtas.actionDetails?.android || null,
            actionWatchNow: sanitizedCtas.actionDetails?.watch_now || null,
            pollQuestion: cleanedPollQuestion,
            poll_question: cleanedPollQuestion,
            pollOptions: cleanedPollOptions,
            poll_options: cleanedPollOptions,
            displayMutualButton: formSelections.displayMutualButton ?? true,
            allowBookmark: formSelections.allowBookmark !== false,
            costPerImpression: useCreditNow ? 0 : costPerImpression,
            totalCost: useCreditNow ? 0 : totalCost,
            isBidded: useCreditNow ? false : isBiddingEnabled,
            bidPrice: useCreditNow ? null : isBiddingEnabled ? bidPrice : null,
            isAdminPost: isAdmin,
            customSponsorName: isAdmin ? formSelections.customSponsorName?.trim() || null : null,
            customBrandName: isAdmin ? formSelections.customSponsorName?.trim() || null : null,
            customSponsorHandle: isAdmin ? formSelections.customSponsorHandle?.trim() || null : null,
            customSponsorLogo: isAdmin ? formSelections.customSponsorLogo?.trim() || null : null,
            customLogoUrl: isAdmin ? formSelections.customSponsorLogo?.trim() || null : null,
            productName: adType === "product_sales" ? formSelections.productName : null,
            productPrice:
              adType === "product_sales"
                ? parseFormattedProductPrice(formSelections.productPrice)
                : null,
            productCtaType: sanitizedCtas.productCtaLink ? sanitizedCtas.productCtaType : null,
            productCtaLink: sanitizedCtas.productCtaLink || null,
            isAiContent: isAiContent,
            is_ai_content: isAiContent,
            retargetSpec: effectiveRetargetSpec,
            retarget_spec: effectiveRetargetSpec,
          },
        }),
      });

      const submitData = await submitResponse.json().catch(() => ({}));
      if (!submitResponse.ok || submitData.error) {
        inFlightRef.current = false;
        setIsSubmitting(false);
        const { toClientFriendlyApiError } = await import("@/lib/utils/clientError");
        const errMsg = toClientFriendlyApiError(
          submitResponse.status,
          submitData,
          "Something went wrong, please try again."
        );
        if (submitData.limitReached) {
          setPendingLimitReached(true);
          setStepError("");
        } else {
          setStepError(errMsg);
        }
        showAppleAlert(errMsg, "warning");
        return;
      }

      clearUserCampaignsCache(session?.user?.email || "");
      if (!editingId) {
        if (onDraftClear) {
          onDraftClear();
        } else {
          removeScopedJsonDraft(AD_DRAFT_STORAGE_PREFIX, LEGACY_AD_DRAFT_KEY, session?.user?.email);
          void clearDraftMediaFiles(getScopedMediaId("ad", session?.user?.email));
        }
      } else if (typeof window !== "undefined") {
        try {
          sessionStorage.removeItem("paayh_edit_ad_id");
        } catch {}
      }

      idempotencyRef.current = null;
      try {
        sessionStorage.setItem("paayh_active_tab", "myads");
        sessionStorage.setItem("paayh_publications_subtab", "ads");
        if (editingId) {
          sessionStorage.setItem("paayh_myads_filter_tab", "review");
        }
        document.cookie = "paayh_active_tab=myads; path=/; max-age=604800; SameSite=Lax";
      } catch {}
      window.dispatchEvent(
        new CustomEvent("paayh_campaign_resubmitted", {
          detail: { id: adId, type: "ad", wasEditing: !!editingId },
        })
      );
      if (useCreditNow) {
        window.dispatchEvent(new CustomEvent("paayh_ad_credit_changed"));
      }
      window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "myads" } }));

      showAppleAlert(
        editingId
          ? "Campaign readjusted and placed back in review! Waiting for approval."
          : adCredit
          ? "Campaign submitted with your free ad credit! Once approved, it will go live to unmonetized users."
          : "Campaign submitted for review! You will be notified once approved to publish it from My Ads.",
        "success"
      );

      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
      }
      redirectTimerRef.current = window.setTimeout(() => {
        window.location.href = "/logged-in?view=myads";
      }, 900);
      inFlightRef.current = false;
      setIsSubmitting(false);
    } catch (err: any) {
      console.error("Submit error details:", err);
      const { toClientFriendlyError } = await import("@/lib/utils/clientError");
      showAppleAlert(toClientFriendlyError(err), "error");
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  return {
    isSubmitting,
    stepError,
    setStepError,
    noticeModal,
    setNoticeModal,
    pendingLimitReached,
    setPendingLimitReached,
    handleInitiateSubmit,
    submitAd,
  };
}

export default useAdSubmission;

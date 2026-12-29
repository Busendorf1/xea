"use client";

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { isAdminEmail } from "@/lib/adminHelper";
import { clearUserCampaignsCache } from "@/lib/campaignsClient";
import {
  clampDailyRetargetCap,
  computeFeedRetargetDailyCost,
  getHighlightDailyFloorRateNgn,
} from "@/lib/highlights/highlightLifecycle";
import { convertUsdToNgn } from "@/lib/utils/currency";
import { globalFormatCurrency } from "./newsCurrencyHelper";
import { NoticeModalData } from "@/components/MyAds/NoticeModal";
import { NewsSession } from "./newsUtils";
import type { ProfileDisplayLike } from "@/lib/utils/profileDisplay";
import { StoredNewsDraft, validateNewsSubmissionInput } from "./newsComposerTypes";
import {
  useNewsProfileStatus,
  useHighestBidSync,
  usePendingHighlightLimit,
} from "./useNewsProfileAndBid";
import { useNewsDraftPersistence } from "./useNewsDraftPersistence";
import {
  fetchHighlightDetailsForEdit,
  uploadHighlightCoverImage,
  removeUploadedHighlightImage,
  submitHighlightRequest,
  applyHighlightSubmitNavigation,
} from "./newsSubmitHelper";

export function useNewsComposer(session: NewsSession, initialProfile?: ProfileDisplayLike | null) {
  const effectiveEmail = session?.user?.email || initialProfile?.email || null;

  const isAdmin = useMemo(() => {
    return Boolean((session?.user as any)?.isAdmin ?? isAdminEmail(effectiveEmail));
  }, [session?.user, effectiveEmail]);

  const [customSponsorName, setCustomSponsorName] = useState("");
  const [customSponsorHandle, setCustomSponsorHandle] = useState("");
  const [customSponsorLogo, setCustomSponsorLogo] = useState("");
  const [step, setStepState] = useState(0);
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaPreview, setMediaPreview] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [interest, setInterest] = useState("");
  const [country, setCountry] = useState("Nigeria");
  const [state, setState] = useState("");
  const [province, setProvince] = useState("");
  const [campaignDays, setCampaignDays] = useState(1);
  const [highlightType, setHighlightType] = useState<"status" | "feed">("status");
  const [dailyRetargetCap, setDailyRetargetCap] = useState<1 | 2 | 3>(1);
  const [scheduledStartAt, setScheduledStartAt] = useState("");
  const [isBiddingEnabled, setIsBiddingEnabled] = useState(false);
  const [bidPrice, setBidPrice] = useState(1000);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [isLoadingEdit, setIsLoadingEdit] = useState<boolean>(false);
  const [isDeliveringActive, setIsDeliveringActive] = useState<boolean>(false);
  const [originalTotalCost, setOriginalTotalCost] = useState<number>(0);
  const [existingImageUrl, setExistingImageUrl] = useState<string | null>(null);
  const [noticeModal, setNoticeModal] = useState<NoticeModalData | null>(null);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [agreedToPolicy, setAgreedToPolicy] = useState(false);
  const [isAiContent, setIsAiContent] = useState(false);
  const [stepError, setStepError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const isSubmittingRef = useRef(false);
  const preservedBidInterestRef = useRef<string | null>(null);
  const editPricingBaselineRef = useRef<{
    isAdminPost: boolean;
    hlBaseCost: number;
    hlBoostCost: number;
    origCost: number;
    loadedDays: number;
    loadedType: "status" | "feed";
    loadedCap: 1 | 2 | 3;
    isBidded: boolean;
    normalizedBidNgn: number;
  } | null>(null);

  const scrollSmoothToTop = useCallback(() => {
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const setStep = useCallback(
    (next: number) => {
      setStepState(next);
      scrollSmoothToTop();
    },
    [scrollSmoothToTop]
  );

  const showError = useCallback(
    (msg: string) => {
      setStepError(msg);
      scrollSmoothToTop();
    },
    [scrollSmoothToTop]
  );

  const { pendingLimitReached, setPendingLimitReached } = usePendingHighlightLimit(editingId);
  const { userProfile, adAccountRestriction } = useNewsProfileStatus(effectiveEmail, initialProfile);
  const billingCountry = userProfile?.country || null;
  const userProfileCountryRef = useRef<string | null | undefined>(userProfile?.country);
  userProfileCountryRef.current = userProfile?.country;
  const highestBid = useHighestBidSync(
    interest,
    preservedBidInterestRef,
    setBidPrice,
    highlightType,
    billingCountry
  );

  const loadHighlightForEdit = useCallback(async (targetId: string) => {
    if (!targetId) return;
    setIsLoadingEdit(true);
    setStepError(null);
    try {
      setEditingId(targetId);
      setStepState(0);
      const { highlight: hl, isDeliveringActive: active, originalTotalCost: origCost } =
        await fetchHighlightDetailsForEdit(targetId);
      const loadedType = String((hl as any).highlight_type || "").toLowerCase() === "feed" ? "feed" : "status";
      const loadedCap = loadedType === "feed" ? clampDailyRetargetCap((hl as any).daily_retarget_cap) : 1;
      const effectiveBillingCountry = userProfileCountryRef.current || null;
      const baseFloorNgn = getHighlightDailyFloorRateNgn(loadedType, effectiveBillingCountry);
      const tierFloorNgn =
        loadedType === "feed" ? computeFeedRetargetDailyCost(loadedCap, baseFloorNgn) : baseFloorNgn;
      const explicitHlCurrency = String((hl as any).currency ?? (hl as any).bid_currency ?? "")
        .trim()
        .toUpperCase();
      const rawBidNum = Number(hl.bid_price || 0);
      const normalizedBidNgn =
        rawBidNum > 0
          ? explicitHlCurrency === "USD"
            ? convertUsdToNgn(rawBidNum)
            : rawBidNum
          : tierFloorNgn;
      const loadedDays = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
      const hlBaseCost = Math.max(0, Number((hl as any).total_cost || 0) || 0);
      const hlBoostCost = Math.max(0, Number((hl as any).boosted_amount || 0) || 0);
      const computedFloorCost =
        loadedDays * (hl.is_bidded ? Math.max(tierFloorNgn, normalizedBidNgn) : tierFloorNgn);
      const resolvedOrigCost = hl.is_admin_post
        ? 0
        : hlBaseCost > 0 || hlBoostCost > 0
        ? Number((hlBaseCost + hlBoostCost).toFixed(2))
        : effectiveBillingCountry
        ? computedFloorCost
        : Math.max(origCost, computedFloorCost);

      editPricingBaselineRef.current = {
        isAdminPost: Boolean(hl.is_admin_post),
        hlBaseCost,
        hlBoostCost,
        origCost,
        loadedDays,
        loadedType,
        loadedCap,
        isBidded: Boolean(hl.is_bidded),
        normalizedBidNgn,
      };
      setIsDeliveringActive(active);
      setOriginalTotalCost(resolvedOrigCost);
      setTitle(hl.title || "");
      setContent(hl.content || "");
      setHighlightType(loadedType);
      setDailyRetargetCap(loadedCap);
      if (hl.interest) {
        if (hl.is_bidded && rawBidNum > 0) preservedBidInterestRef.current = hl.interest;
        setInterest(hl.interest);
      } else {
        setInterest("");
      }
      if (hl.country) setCountry(hl.country);
      if (hl.state) setState(hl.state);
      if (hl.province) setProvince(hl.province);
      if (hl.campaign_days) setCampaignDays(loadedDays);
      if (hl.scheduled_start_at) setScheduledStartAt(String(hl.scheduled_start_at).slice(0, 10));
      if (hl.is_bidded) {
        setIsBiddingEnabled(true);
        setBidPrice(Math.max(tierFloorNgn, normalizedBidNgn));
      } else {
        setIsBiddingEnabled(false);
        setBidPrice(tierFloorNgn);
      }
      if (hl.custom_sponsor_name || (hl as any).custom_brand_name) {
        setCustomSponsorName(hl.custom_sponsor_name || (hl as any).custom_brand_name);
      }
      if (hl.custom_sponsor_handle) setCustomSponsorHandle(hl.custom_sponsor_handle);
      if ((hl as any).custom_logo_url || (hl as any).custom_sponsor_logo) {
        setCustomSponsorLogo((hl as any).custom_logo_url || (hl as any).custom_sponsor_logo);
      }
      setIsAiContent(!!hl.is_ai_content);
      if (hl.image_url) {
        setExistingImageUrl(hl.image_url);
        setMediaPreview(hl.image_url);
      }
      if (typeof window !== "undefined") sessionStorage.removeItem("paayh_edit_news_id");
    } catch (err: any) {
      console.error("Error loading highlight for edit:", err);
      setStepError(err?.message || "Failed to load highlight for editing.");
    } finally {
      setIsLoadingEdit(false);
    }
  }, []);

  useEffect(() => {
    const baseline = editPricingBaselineRef.current;
    if (!editingId || !baseline || baseline.isAdminPost) return;
    if (baseline.hlBaseCost > 0 || baseline.hlBoostCost > 0) return;
    const baseFloorNgn = getHighlightDailyFloorRateNgn(baseline.loadedType, billingCountry);
    const tierFloorNgn =
      baseline.loadedType === "feed"
        ? computeFeedRetargetDailyCost(baseline.loadedCap, baseFloorNgn)
        : baseFloorNgn;
    const computedFloorCost =
      baseline.loadedDays *
      (baseline.isBidded ? Math.max(tierFloorNgn, baseline.normalizedBidNgn) : tierFloorNgn);
    const recomputed = billingCountry
      ? computedFloorCost
      : Math.max(baseline.origCost, computedFloorCost);
    setOriginalTotalCost(recomputed);
  }, [billingCountry, editingId]);

  useEffect(() => {
    const storedEditId = typeof window !== "undefined" ? sessionStorage.getItem("paayh_edit_news_id") : null;
    if (storedEditId) loadHighlightForEdit(storedEditId);
    const handleEditNewsEvent = (e: any) => {
      if (e.detail?.newsId) loadHighlightForEdit(e.detail.newsId);
    };
    window.addEventListener("paayh_edit_news", handleEditNewsEvent);
    return () => window.removeEventListener("paayh_edit_news", handleEditNewsEvent);
  }, [loadHighlightForEdit]);

  const applyRestoredDraft = useCallback((draft: StoredNewsDraft) => {
    if (typeof draft.step === "number") setStepState(draft.step);
    if (draft.title) setTitle(draft.title);
    if (draft.content) setContent(draft.content);
    if (draft.interest) setInterest(draft.interest);
    if (draft.country) setCountry(draft.country);
    if (draft.state) setState(draft.state);
    if (draft.province) setProvince(draft.province);
    if (draft.campaignDays) setCampaignDays(Math.max(1, Math.min(90, Number(draft.campaignDays))));
    if (draft.highlightType === "feed" || draft.highlightType === "status") {
      setHighlightType(draft.highlightType);
    }
    if (draft.dailyRetargetCap) {
      setDailyRetargetCap(clampDailyRetargetCap(draft.dailyRetargetCap));
    }
    if (typeof draft.scheduledStartAt === "string") setScheduledStartAt(draft.scheduledStartAt);
    if (typeof draft.isBiddingEnabled === "boolean") setIsBiddingEnabled(draft.isBiddingEnabled);
    if (typeof draft.bidPrice === "number" && Number.isFinite(draft.bidPrice)) setBidPrice(draft.bidPrice);
    if (typeof draft.isAiContent === "boolean") setIsAiContent(draft.isAiContent);
    if (draft.customSponsorName) setCustomSponsorName(draft.customSponsorName);
    if (draft.customSponsorHandle) setCustomSponsorHandle(draft.customSponsorHandle);
    if (draft.customSponsorLogo) setCustomSponsorLogo(draft.customSponsorLogo);
    setMediaPreview(
      draft.mediaPreview && (draft.mediaPreview.startsWith("http") || draft.mediaPreview.startsWith("data:"))
        ? draft.mediaPreview
        : null
    );
  }, []);

  const applyRestoredMedia = useCallback((file: File, previewUrl: string | null) => {
    setMediaFile(file);
    if (previewUrl) setMediaPreview(previewUrl);
  }, []);

  const resetFormFields = useCallback(() => {
    editPricingBaselineRef.current = null;
    setEditingId(null);
    setIsDeliveringActive(false);
    setOriginalTotalCost(0);
    setExistingImageUrl(null);
    setMediaFile(null);
    setMediaPreview(null);
    setStepState(0);
    setTitle("");
    setContent("");
    setInterest("");
    setCountry("Nigeria");
    setState("");
    setProvince("");
    setCampaignDays(1);
    setHighlightType("status");
    setDailyRetargetCap(1);
    setScheduledStartAt("");
    setIsBiddingEnabled(false);
    setBidPrice(1000);
    setIsAiContent(false);
    setCustomSponsorName("");
    setCustomSponsorHandle("");
    setCustomSponsorLogo("");
    setAgreedToPolicy(false);
    setStepError(null);
    setStatusNotice(null);
  }, []);

  const { flushJsonDraftNow, clearSubmittedDraft, discardDraft, hasDraft } = useNewsDraftPersistence({
    effectiveEmail,
    editingId,
    step,
    title,
    content,
    interest,
    country,
    state,
    province,
    campaignDays,
    highlightType,
    dailyRetargetCap,
    scheduledStartAt,
    isBiddingEnabled,
    bidPrice,
    isAiContent,
    customSponsorName,
    customSponsorHandle,
    customSponsorLogo,
    mediaFile,
    mediaPreview,
    preservedBidInterestRef,
    applyRestoredDraft,
    applyRestoredMedia,
    resetFormFields,
  });

  useEffect(() => {
    return () => {
      if (mediaPreview && mediaPreview.startsWith("blob:")) {
        try { URL.revokeObjectURL(mediaPreview); } catch {}
      }
    };
  }, [mediaPreview]);

  const handleMediaChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setStepError(null);
    const file = e.target.files?.[0];
    if (!file) return;
    const isImage = file.type.startsWith("image/") || /\.(heic|heif|jpg|jpeg|png|webp|gif|svg)$/i.test(file.name);
    if (!isImage) {
      showError("Only image files are allowed for highlights (videos are not permitted).");
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      showError("Cover image must be smaller than 8MB.");
      return;
    }
    setMediaFile(file);
    try {
      setMediaPreview((prev) => {
        if (prev && prev.startsWith("blob:")) {
          try { URL.revokeObjectURL(prev); } catch {}
        }
        return URL.createObjectURL(file);
      });
    } catch {
      const reader = new FileReader();
      reader.onload = () => setMediaPreview(reader.result as string);
      reader.readAsDataURL(file);
    }
  };

  const handleSubmit = async () => {
    if (isSubmittingRef.current) return;
    setStepError(null);
    setStatusNotice(null);
    if (!session || !session.user?.email) {
      showError("User not authenticated. Please log in.");
      return;
    }
    const validation = validateNewsSubmissionInput({
      title,
      content,
      interest,
      country,
      campaignDays,
      isBiddingEnabled,
      bidPrice,
      hasCoverImage: !!mediaFile || !!existingImageUrl,
    });
    if (!validation.ok) {
      showError(validation.error);
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    let uploadedFilename: string | null = null;

    try {
      let finalImageUrl = existingImageUrl;
      if (mediaFile) {
        const uploaded = await uploadHighlightCoverImage(mediaFile);
        finalImageUrl = uploaded.finalImageUrl;
        uploadedFilename = uploaded.uploadedFilename;
      }
      if (!finalImageUrl) throw new Error("Missing highlight cover image.");

      const { submitResponse, submitData } = await submitHighlightRequest({
        editingId,
        title,
        content,
        imageUrl: finalImageUrl,
        interest,
        country,
        state,
        province,
        campaignDays: validation.clampedDays,
        highlightType,
        dailyRetargetCap,
        scheduledStartAt,
        isBiddingEnabled,
        bidPrice,
        customSponsorName,
        customSponsorHandle,
        customSponsorLogo,
        isAiContent,
      });

      if (!submitResponse.ok || submitData.error) {
        const errMsg = submitData.error || `Failed to submit highlight (${submitResponse.status}).`;
        if (submitData.limitReached) {
          setPendingLimitReached(true);
          setStepError(null);
          showAppleAlert(errMsg, "warning");
        } else {
          showError(errMsg);
        }
        return;
      }

      clearUserCampaignsCache(session?.user?.email || "");
      if (!editingId) {
        clearSubmittedDraft();
      } else if (typeof window !== "undefined") {
        try { sessionStorage.removeItem("paayh_edit_news_id"); } catch {}
      }

      applyHighlightSubmitNavigation(editingId, submitData.highlightId || null);
      setStatusNotice(
        isDeliveringActive
          ? "Highlight updates submitted for moderation review! Your live highlight continues running."
          : editingId
          ? "Highlight readjusted and placed back in review! Waiting for approval."
          : "Highlight submitted for moderation review! You will be notified once approved to publish."
      );
      scrollSmoothToTop();
      setTimeout(() => { window.location.href = "/logged-in?view=myads&tab=highlights"; }, 900);
      resetFormFields();
    } catch (err: any) {
      console.error(err);
      await removeUploadedHighlightImage(uploadedFilename);
      showError(err?.message || "An error occurred while submitting highlight.");
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleInitiateSubmit = () => {
    if (isSubmitting || isSubmittingRef.current) return;
    setStepError(null);
    setStatusNotice(null);
    if (!session || !session.user?.email) {
      showError("User not authenticated. Please log in.");
      return;
    }
    const validation = validateNewsSubmissionInput({
      title,
      content,
      interest,
      country,
      campaignDays,
      isBiddingEnabled,
      bidPrice,
      hasCoverImage: !!mediaFile || !!existingImageUrl,
    });
    if (!validation.ok) {
      showError(validation.error);
      return;
    }
    if (!agreedToPolicy) {
      showError("Please confirm your agreement to Paayh's Promotion Policies and Non-Refundable Terms.");
      return;
    }

    const baseFloorNgn = getHighlightDailyFloorRateNgn(highlightType, billingCountry);
    const floorRate =
      highlightType === "feed"
        ? computeFeedRetargetDailyCost(dailyRetargetCap, baseFloorNgn)
        : baseFloorNgn;
    const currentRate = isBiddingEnabled && bidPrice ? Math.max(floorRate, Number(bidPrice)) : floorRate;
    const currentTotalCost = currentRate * validation.clampedDays;
    if (isDeliveringActive && currentTotalCost < originalTotalCost) {
      setNoticeModal({
        title: "Budget Reduction Notice",
        message: `You are reducing your highlight budget from ${globalFormatCurrency(originalTotalCost, billingCountry, { convertFromNgn: true })} to ${globalFormatCurrency(currentTotalCost, billingCountry, { convertFromNgn: true })}. Because advertising payments are strictly non-refundable, reducing your budget will not result in a refund of previously paid funds. Your highlight will continue delivering under the updated settings until complete, after which it will be archived.`,
        confirmText: "Proceed",
        cancelText: "Not Now",
        onConfirm: async () => {
          setNoticeModal(null);
          await handleSubmit();
        },
      });
      return;
    }
    handleSubmit();
  };

  const canNavigateToStep = (targetStep: number) => {
    if (isSubmitting) return false;
    if (targetStep <= step) return true;
    if (!mediaFile && !existingImageUrl) {
      showError("Please select a cover image for your highlight.");
      return false;
    }
    if (targetStep >= 2 && title.trim().length < 3) {
      showError("Title must be at least 3 characters.");
      return false;
    }
    if (targetStep >= 3 && content.trim().length < 10) {
      showError("Content must be at least 10 characters.");
      return false;
    }
    return true;
  };

  return {
    isAdmin,
    customSponsorName,
    setCustomSponsorName,
    customSponsorHandle,
    setCustomSponsorHandle,
    customSponsorLogo,
    setCustomSponsorLogo,
    step,
    setStep,
    mediaFile,
    setMediaFile,
    mediaPreview,
    setMediaPreview,
    title,
    setTitle,
    content,
    setContent,
    interest,
    setInterest,
    country,
    setCountry,
    state,
    setState,
    province,
    setProvince,
    campaignDays,
    setCampaignDays,
    highlightType,
    setHighlightType,
    dailyRetargetCap,
    setDailyRetargetCap,
    scheduledStartAt,
    setScheduledStartAt,
    isBiddingEnabled,
    setIsBiddingEnabled,
    bidPrice,
    setBidPrice,
    highestBid,
    editingId,
    isLoadingEdit,
    existingImageUrl,
    setExistingImageUrl,
    noticeModal,
    setNoticeModal,
    isSubmitting,
    agreedToPolicy,
    setAgreedToPolicy,
    isAiContent,
    setIsAiContent,
    stepError,
    setStepError,
    statusNotice,
    pendingLimitReached,
    adAccountRestriction,
    userProfile,
    billingCountry,
    handleMediaChange,
    handleInitiateSubmit,
    canNavigateToStep,
    discardDraft,
    flushDraft: flushJsonDraftNow,
    hasDraft,
  };
}

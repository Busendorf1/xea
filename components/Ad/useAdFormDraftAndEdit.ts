"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useSearchParams } from "next/navigation";
import { AdFormSelections } from "./types";
import { sanitizeAdCtasForCategory } from "@/lib/ads/ctaRestrictions";
import { convertNgnToUsd, getUserCurrency } from "@/lib/utils/currency";
import {
  AD_DRAFT_STORAGE_PREFIX,
  LEGACY_AD_DRAFT_KEY,
  clearDraftMediaFiles,
  getScopedDraftStorageKey,
  getScopedMediaId,
  loadDraftMediaFiles,
  readScopedJsonDraft,
  removeScopedJsonDraft,
  saveDraftMediaFiles,
  writeScopedJsonDraft,
} from "../../lib/utils/composerDraftStorage";
import {
  StoredAdDraft,
  cloneInitialFormSelections,
  hasPendingEditSession,
  isDefaultAdFormSelections,
  parseEditAdPayload,
  resolveStoredAdType,
  restoreSelectionsFromDraft,
} from "./adFormDraftHelpers";

export const initialFormSelections: AdFormSelections = {
  industry: [],
  interest: [],
  lifestyle: [],
  behavior: [],
  personality: [],
  ageRange: [18, 65],
  targetingAll: false,
  impressions: 100,
  campaignDays: 5,
  scheduledStartAt: "",
  userFrequencyCap: 1,
  country: "",
  state: "",
  province: "",
  targetLocations: [],
  gender: "",
  employmentStatus: [],
  adMediaType: "",
  adContent: "",
  adMediaFiles: [],
  existingMedia: "",
  adActionButtons: [],
  actionDetails: {
    phone: "",
    whatsapp: "",
    website: "",
    email: "",
    ios: "",
    android: "",
    watch_now: "",
  },
  displayMutualButton: false,
  allowBookmark: true,
  productName: "",
  productPrice: "",
  productCtaType: "Buy",
  productCtaLink: "",
  customSponsorName: "",
  customSponsorHandle: "",
  customSponsorLogo: "",
  pollQuestion: "",
  pollOptions: ["", ""],
  retargetSpec: null,
};

export function useAdFormDraftAndEdit(
  draftEmail?: string | null,
  advertiserCountry?: string | null
) {
  const searchParams = useSearchParams();
  const editAdId = searchParams ? searchParams.get("id") : null;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isDeliveringActive, setIsDeliveringActive] = useState<boolean>(false);
  const [originalTotalCost, setOriginalTotalCost] = useState<number>(0);

  const [step, setStep] = useState(0);
  const [isAiContent, setIsAiContent] = useState(false);
  const [adType, setAdType] = useState("politics");
  const [isBiddingEnabled, setIsBiddingEnabled] = useState(false);
  const [bidPrice, setBidPriceState] = useState(0);
  const [formSelections, setFormSelections] = useState<AdFormSelections>(() =>
    cloneInitialFormSelections(initialFormSelections)
  );

  const scopeKey = getScopedDraftStorageKey(AD_DRAFT_STORAGE_PREFIX, draftEmail);
  const mediaScopeId = getScopedMediaId("ad", draftEmail);

  const prevAdTypeRef = useRef<string>(adType);
  const hydratedScopeRef = useRef<string | null>(null);
  const hasLoadedMediaRef = useRef<boolean>(false);
  const submittedRef = useRef<boolean>(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevStepRef = useRef<number>(step);
  const lastSavedMediaCountRef = useRef<number>(0);
  const draftEmailRef = useRef<string | null | undefined>(draftEmail);
  const advertiserCountryRef = useRef<string | null | undefined>(advertiserCountry);
  const loadedEditNgnRef = useRef<{
    isBidded: boolean;
    bidNgn: number | null;
    totalCostNgn: number;
  } | null>(null);
  const hasUserEditedBidRef = useRef<boolean>(false);
  const mediaScopeIdRef = useRef<string>(mediaScopeId);
  const editingIdRef = useRef<string | null>(editingId);
  const editAdIdRef = useRef<string | null>(editAdId);
  const editFetchSeqRef = useRef<number>(0);
  const editAbortRef = useRef<AbortController | null>(null);
  draftEmailRef.current = draftEmail;
  advertiserCountryRef.current = advertiserCountry;
  mediaScopeIdRef.current = mediaScopeId;
  editingIdRef.current = editingId;
  editAdIdRef.current = editAdId;

  const setBidPrice = useCallback((nextVal: number | ((prev: number) => number)) => {
    hasUserEditedBidRef.current = true;
    setBidPriceState(nextVal);
  }, []);

  const hydrateDraftForScope = useCallback(
    (force = false) => {
      if (!force && hasPendingEditSession(editingIdRef.current, editAdIdRef.current)) return;
      if (!force && hydratedScopeRef.current === scopeKey) return;

      hasLoadedMediaRef.current = false;
      submittedRef.current = false;

      const { draft } = readScopedJsonDraft<StoredAdDraft>(
        AD_DRAFT_STORAGE_PREFIX,
        LEGACY_AD_DRAFT_KEY,
        draftEmail
      );

      if (draft) {
        const resolvedDraftAdType = resolveStoredAdType(draft.adType, adType);
        if (typeof draft.step === "number") {
          prevStepRef.current = draft.step;
          setStep(draft.step);
        }
        if (draft.adType) {
          prevAdTypeRef.current = resolvedDraftAdType;
          setAdType(resolvedDraftAdType);
        }
        if (typeof draft.isBiddingEnabled === "boolean") {
          setIsBiddingEnabled(draft.isBiddingEnabled);
        }
        if (typeof draft.bidPrice === "number") {
          setBidPriceState(draft.bidPrice);
        }
        if (typeof draft.isAiContent === "boolean") {
          setIsAiContent(draft.isAiContent);
        }
        if (draft.formSelections) {
          const restoredSelections = draft.formSelections;
          setFormSelections((prev) =>
            restoreSelectionsFromDraft(
              prev,
              resolvedDraftAdType,
              restoredSelections,
              initialFormSelections.actionDetails
            )
          );
        }
      }

      hydratedScopeRef.current = scopeKey;

      let cancelled = false;
      const targetMediaScope = mediaScopeId;
      void loadDraftMediaFiles(targetMediaScope).then((restoredFiles) => {
        if (cancelled) return;
        if (mediaScopeIdRef.current !== targetMediaScope) return;
        if (submittedRef.current) return;
        if (hasPendingEditSession(editingIdRef.current, editAdIdRef.current)) return;

        if (restoredFiles.length > 0) {
          lastSavedMediaCountRef.current = restoredFiles.length;
          setFormSelections((prev) => ({
            ...prev,
            adMediaFiles: restoredFiles,
          }));
        }
        hasLoadedMediaRef.current = true;
      });

      return () => {
        cancelled = true;
      };
    },
    [draftEmail, mediaScopeId, scopeKey]
  );

  useEffect(() => {
    if (hasPendingEditSession(editingIdRef.current, editAdIdRef.current)) return;
    return hydrateDraftForScope(false);
  }, [editingId, editAdId, hydrateDraftForScope]);

  const isDefaultState =
    step === 0 &&
    adType === "politics" &&
    !isBiddingEnabled &&
    bidPrice === 0 &&
    !isAiContent &&
    isDefaultAdFormSelections(formSelections, initialFormSelections);

  const { adMediaFiles, ...serializableSelections } = formSelections;

  const latestSnapshotRef = useRef({
    editingId,
    editAdId,
    draftEmail,
    scopeKey,
    hydratedScope: hydratedScopeRef.current,
    isDefaultState,
    draft: {
      step,
      adType,
      isBiddingEnabled,
      bidPrice,
      isAiContent,
      formSelections: serializableSelections,
      updatedAt: Date.now(),
    } as StoredAdDraft,
  });

  latestSnapshotRef.current = {
    editingId,
    editAdId,
    draftEmail,
    scopeKey,
    hydratedScope: hydratedScopeRef.current,
    isDefaultState,
    draft: {
      step,
      adType,
      isBiddingEnabled,
      bidPrice,
      isAiContent,
      formSelections: serializableSelections,
      updatedAt: Date.now(),
    },
  };

  const flushJsonDraftNow = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const snap = latestSnapshotRef.current;
    if (submittedRef.current) return;
    if (hasPendingEditSession(snap.editingId, snap.editAdId)) return;
    if (snap.hydratedScope !== snap.scopeKey) return;
    if (snap.isDefaultState) return;
    writeScopedJsonDraft(AD_DRAFT_STORAGE_PREFIX, snap.draftEmail, snap.draft);
  }, []);

  useEffect(() => {
    if (hasPendingEditSession(editingId, editAdId)) return;
    if (hydratedScopeRef.current !== scopeKey) return;
    if (submittedRef.current) return;

    if (isDefaultState) {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      return;
    }

    if (prevStepRef.current !== step) {
      prevStepRef.current = step;
      flushJsonDraftNow();
      return;
    }

    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      flushJsonDraftNow();
    }, 350);

    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [
    step,
    adType,
    isBiddingEnabled,
    bidPrice,
    isAiContent,
    formSelections,
    editingId,
    editAdId,
    scopeKey,
    isDefaultState,
    flushJsonDraftNow,
  ]);

  useEffect(() => {
    if (hasPendingEditSession(editingId, editAdId)) return;
    if (!hasLoadedMediaRef.current || submittedRef.current) return;

    if (adMediaFiles.length > 0) {
      lastSavedMediaCountRef.current = adMediaFiles.length;
      void saveDraftMediaFiles(mediaScopeId, adMediaFiles);
    } else if (lastSavedMediaCountRef.current > 0) {
      lastSavedMediaCountRef.current = 0;
      void clearDraftMediaFiles(mediaScopeId);
    }
  }, [adMediaFiles, editingId, editAdId, mediaScopeId]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flushJsonDraftNow();
      }
    };
    const handlePageHide = () => {
      flushJsonDraftNow();
    };
    const handleBeforeUnload = () => {
      flushJsonDraftNow();
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", handlePageHide);
      window.addEventListener("beforeunload", handleBeforeUnload);
    }

    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", handlePageHide);
        window.removeEventListener("beforeunload", handleBeforeUnload);
      }
      flushJsonDraftNow();
    };
  }, [flushJsonDraftNow]);

  const loadAdForEdit = async (targetId: string) => {
    if (!targetId) return;
    const seq = ++editFetchSeqRef.current;
    editAbortRef.current?.abort();
    const controller = new AbortController();
    editAbortRef.current = controller;
    try {
      editingIdRef.current = targetId;
      setEditingId(targetId);
      setStep(0);
      const res = await fetch(`/api/campaigns/details?id=${encodeURIComponent(targetId)}`, {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (seq !== editFetchSeqRef.current) return;
      const data = await res.json();
      if (seq !== editFetchSeqRef.current) return;
      if (data.success && data.ad) {
        const parsed = parseEditAdPayload(data, adType, advertiserCountryRef.current);
        setIsDeliveringActive(parsed.isDeliveringActive);
        loadedEditNgnRef.current = {
          isBidded: parsed.isBiddedAd,
          bidNgn: parsed.isBiddedAd && parsed.rawBidNgn > 0 ? parsed.rawBidNgn : null,
          totalCostNgn: parsed.rawOrigTotalNgn,
        };
        hasUserEditedBidRef.current = false;
        setOriginalTotalCost(parsed.resolvedOrigTotal);
        setIsBiddingEnabled(parsed.isBiddedAd);
        setBidPriceState(parsed.resolvedLocalBid);
        if (parsed.hasExplicitAdType) {
          prevAdTypeRef.current = parsed.resolvedEditAdType;
          setAdType(parsed.resolvedEditAdType);
        }
        if (parsed.isAiContent !== null) {
          setIsAiContent(parsed.isAiContent);
        }
        setFormSelections((prev) => parsed.buildSelections(prev));
      }
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("paayh_edit_ad_id");
      }
    } catch (err: unknown) {
      if ((err as Error)?.name === "AbortError") return;
      console.error("Error fetching ad details for edit:", err);
    }
  };

  useEffect(() => {
    if (!editingId || !loadedEditNgnRef.current) return;
    const isUsdUser = getUserCurrency(advertiserCountry) === "USD";
    const { isBidded: loadedBidded, bidNgn, totalCostNgn } = loadedEditNgnRef.current;
    setOriginalTotalCost(isUsdUser ? convertNgnToUsd(totalCostNgn) : totalCostNgn);
    if (loadedBidded && bidNgn && !hasUserEditedBidRef.current) {
      setBidPriceState(isUsdUser && bidNgn >= 15 ? convertNgnToUsd(bidNgn) : bidNgn);
    }
  }, [advertiserCountry, editingId]);

  useEffect(() => {
    const searchId = editAdId;
    const storedEditId = typeof window !== "undefined" ? sessionStorage.getItem("paayh_edit_ad_id") : null;
    const targetId = searchId || storedEditId;
    if (targetId) {
      loadAdForEdit(targetId);
    }

    const handleEditAdEvent = (e: any) => {
      const adId = e.detail?.adId;
      if (adId) {
        loadAdForEdit(adId);
      }
    };

    window.addEventListener("paayh_edit_ad", handleEditAdEvent);
    return () => {
      editAbortRef.current?.abort();
      window.removeEventListener("paayh_edit_ad", handleEditAdEvent);
    };
  }, [editAdId]);

  useEffect(() => {
    if (prevAdTypeRef.current !== adType) {
      prevAdTypeRef.current = adType;
      setFormSelections((prev) =>
        sanitizeAdCtasForCategory(adType, {
          ...prev,
          industry: [],
          interest: [],
          lifestyle: [],
          behavior: [],
          personality: [],
        })
      );
    }
  }, [adType]);

  const clearDraft = useCallback((markSubmitted = true) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (markSubmitted) {
      submittedRef.current = true;
    }
    lastSavedMediaCountRef.current = 0;
    removeScopedJsonDraft(AD_DRAFT_STORAGE_PREFIX, LEGACY_AD_DRAFT_KEY, draftEmailRef.current);
    void clearDraftMediaFiles(mediaScopeIdRef.current);
  }, []);

  const resetForm = useCallback(() => {
    clearDraft(false);
    submittedRef.current = false;
    if (typeof window !== "undefined") {
      try {
        sessionStorage.removeItem("paayh_edit_ad_id");
      } catch {}
    }
    editingIdRef.current = null;
    loadedEditNgnRef.current = null;
    hasUserEditedBidRef.current = false;
    setEditingId(null);
    setIsDeliveringActive(false);
    setOriginalTotalCost(0);
    prevStepRef.current = 0;
    setStep(0);
    prevAdTypeRef.current = "politics";
    setAdType("politics");
    setIsBiddingEnabled(false);
    setBidPriceState(0);
    setIsAiContent(false);
    setFormSelections(cloneInitialFormSelections(initialFormSelections));
    hydratedScopeRef.current = scopeKey;
    hasLoadedMediaRef.current = true;
  }, [clearDraft, scopeKey]);

  const exitEditMode = useCallback(() => {
    if (typeof window !== "undefined") {
      try {
        sessionStorage.removeItem("paayh_edit_ad_id");
      } catch {}
    }
    editingIdRef.current = null;
    loadedEditNgnRef.current = null;
    hasUserEditedBidRef.current = false;
    lastSavedMediaCountRef.current = 0;
    setEditingId(null);
    setIsDeliveringActive(false);
    setOriginalTotalCost(0);
    prevStepRef.current = 0;
    setStep(0);
    prevAdTypeRef.current = "politics";
    setAdType("politics");
    setIsBiddingEnabled(false);
    setBidPriceState(0);
    setIsAiContent(false);
    setFormSelections(cloneInitialFormSelections(initialFormSelections));
    hydratedScopeRef.current = null;
    hydrateDraftForScope(true);
  }, [hydrateDraftForScope]);

  const hasDraft = !editingId && !isDefaultState;

  return {
    editingId,
    setEditingId,
    isDeliveringActive,
    setIsDeliveringActive,
    originalTotalCost,
    setOriginalTotalCost,
    step,
    setStep,
    adType,
    setAdType,
    isBiddingEnabled,
    setIsBiddingEnabled,
    bidPrice,
    setBidPrice,
    isAiContent,
    setIsAiContent,
    formSelections,
    setFormSelections,
    clearDraft,
    flushDraft: flushJsonDraftNow,
    resetForm,
    discardDraft: resetForm,
    exitEditMode,
    hasDraft,
  };
}

export default useAdFormDraftAndEdit;

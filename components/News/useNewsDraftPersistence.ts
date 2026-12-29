"use client";

import { useEffect, useRef, useCallback, MutableRefObject } from "react";
import {
  LEGACY_NEWS_DRAFT_KEY,
  NEWS_DRAFT_STORAGE_PREFIX,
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
  StoredNewsDraft,
  createPreviewUrlFromFile,
  hasPendingNewsEditSession,
} from "./newsComposerTypes";

interface UseNewsDraftPersistenceParams {
  effectiveEmail: string | null;
  editingId: string | null;
  step: number;
  title: string;
  content: string;
  interest: string;
  country: string;
  state: string;
  province: string;
  campaignDays: number;
  highlightType: "status" | "feed";
  dailyRetargetCap: 1 | 2 | 3;
  scheduledStartAt: string;
  isBiddingEnabled: boolean;
  bidPrice: number;
  isAiContent: boolean;
  customSponsorName: string;
  customSponsorHandle: string;
  customSponsorLogo: string;
  mediaFile: File | null;
  mediaPreview: string | null;
  preservedBidInterestRef: MutableRefObject<string | null>;
  applyRestoredDraft: (draft: StoredNewsDraft) => void;
  applyRestoredMedia: (file: File, previewUrl: string | null) => void;
  resetFormFields: () => void;
}

export function useNewsDraftPersistence({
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
}: UseNewsDraftPersistenceParams) {
  const scopeKey = getScopedDraftStorageKey(NEWS_DRAFT_STORAGE_PREFIX, effectiveEmail);
  const mediaScopeId = getScopedMediaId("news", effectiveEmail);

  const hydratedScopeRef = useRef<string | null>(null);
  const hasLoadedMediaRef = useRef<boolean>(false);
  const submittedRef = useRef<boolean>(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevStepRef = useRef<number>(step);
  const lastSavedMediaPresentRef = useRef<boolean>(false);
  const draftEmailRef = useRef<string | null>(effectiveEmail);
  const mediaScopeIdRef = useRef<string>(mediaScopeId);
  draftEmailRef.current = effectiveEmail;
  mediaScopeIdRef.current = mediaScopeId;

  const isDefaultState =
    step === 0 &&
    title === "" &&
    content === "" &&
    interest === "" &&
    country === "Nigeria" &&
    state === "" &&
    province === "" &&
    campaignDays === 1 &&
    highlightType === "status" &&
    dailyRetargetCap === 1 &&
    scheduledStartAt === "" &&
    !isBiddingEnabled &&
    bidPrice === 1000 &&
    !isAiContent &&
    customSponsorName === "" &&
    customSponsorHandle === "" &&
    customSponsorLogo === "" &&
    !mediaFile &&
    !mediaPreview;

  const serializableMediaPreview =
    mediaPreview && !mediaPreview.startsWith("blob:") ? mediaPreview : null;

  const latestSnapshotRef = useRef({
    editingId,
    effectiveEmail,
    scopeKey,
    hydratedScope: hydratedScopeRef.current,
    isDefaultState,
    draft: {} as StoredNewsDraft,
  });

  latestSnapshotRef.current = {
    editingId,
    effectiveEmail,
    scopeKey,
    hydratedScope: hydratedScopeRef.current,
    isDefaultState,
    draft: {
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
      mediaPreview: serializableMediaPreview,
      updatedAt: Date.now(),
    },
  };

  const hydrateDraftForScope = useCallback(
    (force = false) => {
      if (!force && hasPendingNewsEditSession(editingId)) return;
      if (!force && hydratedScopeRef.current === scopeKey) return;

      hasLoadedMediaRef.current = false;
      submittedRef.current = false;

      const { draft } = readScopedJsonDraft<StoredNewsDraft>(
        NEWS_DRAFT_STORAGE_PREFIX,
        LEGACY_NEWS_DRAFT_KEY,
        effectiveEmail
      );

      if (draft) {
        if (typeof draft.step === "number") {
          prevStepRef.current = draft.step;
        }
        if (draft.interest && (typeof draft.bidPrice === "number" || typeof draft.isBiddingEnabled === "boolean")) {
          preservedBidInterestRef.current = draft.interest;
        }
        applyRestoredDraft(draft);
      }

      hydratedScopeRef.current = scopeKey;

      let cancelled = false;
      const targetMediaScope = mediaScopeId;
      void loadDraftMediaFiles(targetMediaScope).then(async (restoredFiles) => {
        if (cancelled) return;
        if (mediaScopeIdRef.current !== targetMediaScope) return;
        if (submittedRef.current) return;
        if (hasPendingNewsEditSession(editingId)) return;

        const restoredFile = restoredFiles[0] || null;
        if (restoredFile) {
          lastSavedMediaPresentRef.current = true;
          const restoredUrl = await createPreviewUrlFromFile(restoredFile);
          if (!cancelled && mediaScopeIdRef.current === targetMediaScope) {
            applyRestoredMedia(restoredFile, restoredUrl);
          }
        }
        hasLoadedMediaRef.current = true;
      });

      return () => {
        cancelled = true;
      };
    },
    [editingId, effectiveEmail, mediaScopeId, scopeKey, preservedBidInterestRef, applyRestoredDraft, applyRestoredMedia]
  );

  useEffect(() => {
    if (hasPendingNewsEditSession(editingId)) return;
    return hydrateDraftForScope(false);
  }, [editingId, hydrateDraftForScope]);

  const flushJsonDraftNow = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const snap = latestSnapshotRef.current;
    if (submittedRef.current) return;
    if (hasPendingNewsEditSession(snap.editingId)) return;
    if (snap.hydratedScope !== snap.scopeKey) return;
    if (snap.isDefaultState) return;

    writeScopedJsonDraft(NEWS_DRAFT_STORAGE_PREFIX, snap.effectiveEmail, snap.draft);
  }, []);

  useEffect(() => {
    if (hasPendingNewsEditSession(editingId)) return;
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

    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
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
    editingId,
    scopeKey,
    isDefaultState,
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
    mediaFile,
    mediaPreview,
    flushJsonDraftNow,
  ]);

  // Persist binary highlight cover file immediately (memory + IndexedDB)
  useEffect(() => {
    if (hasPendingNewsEditSession(editingId)) return;
    if (!hasLoadedMediaRef.current || submittedRef.current) return;

    if (mediaFile) {
      lastSavedMediaPresentRef.current = true;
      void saveDraftMediaFiles(mediaScopeId, [mediaFile]);
    } else if (lastSavedMediaPresentRef.current) {
      lastSavedMediaPresentRef.current = false;
      void clearDraftMediaFiles(mediaScopeId);
    }
  }, [mediaFile, editingId, mediaScopeId]);

  // Flush pending JSON draft on unmount, tab hide, pagehide, or beforeunload
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flushJsonDraftNow();
      }
    };
    const handleFlush = () => flushJsonDraftNow();

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", handleFlush);
      window.addEventListener("beforeunload", handleFlush);
    }

    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", handleFlush);
        window.removeEventListener("beforeunload", handleFlush);
      }
      flushJsonDraftNow();
    };
  }, [flushJsonDraftNow]);

  const clearSubmittedDraft = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    submittedRef.current = true;
    lastSavedMediaPresentRef.current = false;
    removeScopedJsonDraft(NEWS_DRAFT_STORAGE_PREFIX, LEGACY_NEWS_DRAFT_KEY, draftEmailRef.current);
    void clearDraftMediaFiles(mediaScopeIdRef.current);
  }, []);

  const discardDraft = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    submittedRef.current = false;
    lastSavedMediaPresentRef.current = false;
    preservedBidInterestRef.current = null;
    removeScopedJsonDraft(NEWS_DRAFT_STORAGE_PREFIX, LEGACY_NEWS_DRAFT_KEY, draftEmailRef.current);
    void clearDraftMediaFiles(mediaScopeIdRef.current);
    if (typeof window !== "undefined") {
      try {
        sessionStorage.removeItem("paayh_edit_news_id");
        sessionStorage.removeItem("paayh_edit_news");
      } catch {}
    }
    prevStepRef.current = 0;
    resetFormFields();
    hydratedScopeRef.current = scopeKey;
    hasLoadedMediaRef.current = true;
  }, [scopeKey, preservedBidInterestRef, resetFormFields]);

  return {
    flushJsonDraftNow,
    clearSubmittedDraft,
    discardDraft,
    hasDraft: !editingId && !isDefaultState,
  };
}

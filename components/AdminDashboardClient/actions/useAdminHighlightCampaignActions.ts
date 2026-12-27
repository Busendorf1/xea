"use client";

import React from "react";
import type { AdminTab } from "../AdminLayoutAndCampaignTabs";
import type { DirectHighlightFormState } from "../AdminDirectPostTab";
import { uploadAdminMediaAsset } from "../adminDirectUploadHelper";

export const DEFAULT_DIRECT_HIGHLIGHT_FORM: DirectHighlightFormState = {
  postStyle: "branded",
  customBrandName: "",
  customLogoUrl: "",
  title: "",
  content: "",
  interest: "Business",
  country: "",
  campaignDays: 3,
  userEmail: "admin@paayh.com",
  targetBehaviorSegments: [],
  targetUserEmails: "",
};

export interface AdminHighlightCampaignParams {
  campaignActionLoading: string | null;
  setCampaignActionLoading: (v: string | null) => void;
  editHighlightData: any;
  setEditHighlightData: (d: any) => void;
  setPendingHighlights: React.Dispatch<React.SetStateAction<any[]>>;
  setActiveHighlights: React.Dispatch<React.SetStateAction<any[]>>;
  setPendingHighlightsCount: React.Dispatch<React.SetStateAction<number>>;
  setActiveHighlightsCount: React.Dispatch<React.SetStateAction<number>>;
  highlightForm: DirectHighlightFormState;
  setHighlightForm: React.Dispatch<React.SetStateAction<DirectHighlightFormState>>;
  highlightFormFile: File | null;
  setHighlightFormFile: React.Dispatch<React.SetStateAction<File | null>>;
  highlightLogoFile: File | null;
  setHighlightLogoFile: React.Dispatch<React.SetStateAction<File | null>>;
  setUploading: (u: boolean) => void;
  handleRefresh: () => void;
  fetchOverviewStats: (fresh?: boolean) => void;
  handleTabChange: (tab: AdminTab) => void;
  alertDialog: (message: string, title?: string) => Promise<boolean | void>;
  confirmDialog: (message: string, title?: string, isDestructive?: boolean) => Promise<boolean>;
  promptDialog: (message: string, defaultValue?: string, title?: string) => Promise<string | null>;
}

export function useAdminHighlightCampaignActions(params: AdminHighlightCampaignParams) {
  const {
    campaignActionLoading,
    setCampaignActionLoading,
    editHighlightData,
    setEditHighlightData,
    setPendingHighlights,
    setActiveHighlights,
    setPendingHighlightsCount,
    setActiveHighlightsCount,
    highlightForm,
    setHighlightForm,
    highlightFormFile,
    setHighlightFormFile,
    highlightLogoFile,
    setHighlightLogoFile,
    setUploading,
    handleRefresh,
    fetchOverviewStats,
    handleTabChange,
    alertDialog,
    confirmDialog,
    promptDialog,
  } = params;

  const handleApproveHighlight = async (highlight: any) => {
    if (campaignActionLoading) return;
    const isPaid = String(highlight.payment_status || "").toLowerCase().trim() === "paid";
    const confirmed = await confirmDialog(
      `Are you sure you want to APPROVE this Highlight ("${highlight.title || highlight.id}")? ${
        isPaid
          ? "It will go live immediately."
          : "The advertiser will have 3 days to complete payment and publish it live."
      }`,
      "Approve Highlight",
      false
    );
    if (!confirmed) return;

    setCampaignActionLoading(`approve-hl-${highlight.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve_highlight", id: highlight.id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Approval failed");

      setPendingHighlights((prev) =>
        prev.map((h) =>
          h.id === highlight.id ? { ...h, admin_statement: `APPROVED:${new Date().toISOString()}` } : h
        )
      );

      handleRefresh();
      fetchOverviewStats(true);
    } catch (e: any) {
      await alertDialog(`Error approving highlight: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleRejectHighlight = async (highlight: any) => {
    if (campaignActionLoading) return;
    const feedback = await promptDialog(
      "Enter a reason or feedback for rejecting this Highlight (visible to the user to adjust):",
      "",
      "Reject Highlight"
    );
    if (feedback === null) return;

    const confirmed = await confirmDialog(
      `Are you sure you want to REJECT this Highlight?\n\nReason to user: "${feedback}"`,
      "Reject Highlight",
      true
    );
    if (!confirmed) return;

    setCampaignActionLoading(`reject-hl-${highlight.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "reject_highlight",
          id: highlight.id,
          payload: { statement: feedback, reason: feedback },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Rejection failed");

      setPendingHighlights((prev) =>
        prev.map((h) => (h.id === highlight.id ? { ...h, admin_statement: `REJECTED:${feedback}` } : h))
      );

      handleRefresh();
      fetchOverviewStats(true);
    } catch (e: any) {
      await alertDialog(`Error rejecting highlight: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleTogglePauseHighlight = async (highlight: any) => {
    if (campaignActionLoading) return;
    const targetState = !highlight.is_paused;
    const confirmed = await confirmDialog(
      `Are you sure you want to ${targetState ? "PAUSE" : "RESUME"} this Highlight?`,
      targetState ? "Pause Highlight" : "Resume Highlight",
      targetState
    );
    if (!confirmed) return;

    setCampaignActionLoading(`pause-hl-${highlight.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: targetState ? "pause_highlight" : "resume_highlight",
          id: highlight.id,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Toggle failed");

      const nextStatement = targetState ? (highlight.admin_statement || null) : null;
      setActiveHighlights((prev) =>
        prev.map((h) =>
          h.id === highlight.id
            ? { ...h, is_paused: targetState, admin_statement: nextStatement }
            : h
        )
      );
      setPendingHighlights((prev) =>
        prev.map((h) =>
          h.id === highlight.id
            ? { ...h, is_paused: targetState, admin_statement: nextStatement }
            : h
        )
      );

      await alertDialog(`Highlight successfully ${targetState ? "paused" : "resumed"}!`, "Highlight Updated");
      handleRefresh();
      fetchOverviewStats(true);
    } catch (e: any) {
      await alertDialog(`Error updating highlight: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleSaveHighlightEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editHighlightData || !editHighlightData.id || campaignActionLoading) return;

    setCampaignActionLoading(`edit-hl-${editHighlightData.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_highlight_edit",
          id: editHighlightData.id,
          payload: editHighlightData,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update highlight");

      await alertDialog("Highlight details updated successfully!", "Highlight Saved");
      setEditHighlightData(null);
      handleRefresh();
    } catch (e: any) {
      await alertDialog(`Error saving highlight: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleDeleteHighlight = async (highlight: any) => {
    if (campaignActionLoading) return;
    const confirmed = await confirmDialog("Are you sure you want to PERMANENTLY delete this highlight?", "Delete Highlight", true);
    if (!confirmed) {
      return;
    }

    setCampaignActionLoading(`delete-hl-${highlight.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_highlight",
          id: highlight.id,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to delete highlight");

      setPendingHighlights((prev) => prev.filter((h) => h.id !== highlight.id));
      setActiveHighlights((prev) => prev.filter((h) => h.id !== highlight.id));
      setPendingHighlightsCount((c) => Math.max(0, c - 1));
      setActiveHighlightsCount((c) => Math.max(0, c - 1));

      await alertDialog("Highlight deleted permanently.", "Highlight Deleted");
      handleRefresh();
      fetchOverviewStats(true);
    } catch (e: any) {
      await alertDialog(`Error deleting highlight: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handlePostHighlightDirect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!highlightFormFile) {
      await alertDialog("Please select a cover image file to upload.", "Cover Image Required");
      return;
    }
    if (highlightForm.title.trim().length < 3) {
      await alertDialog("Highlight title must be at least 3 characters.", "Validation Error");
      return;
    }
    if (highlightForm.content.trim().length < 5) {
      await alertDialog("Highlight content must be at least 5 characters.", "Validation Error");
      return;
    }

    setUploading(true);
    const highlightId = crypto.randomUUID();
    const isPlain = highlightForm.postStyle === "plain";

    try {
      const coverUrl = await uploadAdminMediaAsset(
        highlightFormFile,
        "news",
        highlightId
      );

      let resolvedLogoUrl: string | null = null;
      if (!isPlain) {
        if (highlightLogoFile) {
          resolvedLogoUrl = await uploadAdminMediaAsset(
            highlightLogoFile,
            "news",
            `${highlightId}_logo`
          );
        } else if (highlightForm.customLogoUrl.trim()) {
          resolvedLogoUrl = highlightForm.customLogoUrl.trim();
        }
      }

      const cleanBrand = !isPlain
        ? highlightForm.customBrandName.trim().replace(/^@+/, "").trim() || null
        : null;

      const newHighlight = {
        id: highlightId,
        post_style: highlightForm.postStyle,
        custom_brand_name: cleanBrand,
        custom_logo_url: resolvedLogoUrl,
        title: highlightForm.title.trim(),
        content: highlightForm.content.trim(),
        image_url: coverUrl,
        interest: highlightForm.interest,
        country: highlightForm.country.trim() || null,
        campaign_days: Math.max(1, highlightForm.campaignDays || 3),
        user_email: highlightForm.userEmail.toLowerCase().trim(),
        target_behavior_segments: Array.isArray(highlightForm.targetBehaviorSegments)
          ? highlightForm.targetBehaviorSegments
          : [],
        target_user_emails: highlightForm.targetUserEmails || "",
      };

      const response = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "direct_post_highlight", payload: newHighlight }),
      });

      const resData = await response.json();
      if (!response.ok) {
        await alertDialog(
          `Highlight posting failed: ${resData.error || "Server error"}`,
          "Publish Failed"
        );
      } else {
        await alertDialog(
          resData.message || "Free highlight published directly to active feed!",
          "Published Live"
        );
        setHighlightForm({
          ...DEFAULT_DIRECT_HIGHLIGHT_FORM,
          userEmail: highlightForm.userEmail || "admin@paayh.com",
        });
        setHighlightFormFile(null);
        setHighlightLogoFile(null);
        fetchOverviewStats(true);
        handleTabChange("active-highlights");
      }
    } catch (e: any) {
      await alertDialog(`Direct highlight posting error: ${e.message}`, "Publish Failed");
    } finally {
      setUploading(false);
    }
  };

  return {
    handleApproveHighlight,
    handleRejectHighlight,
    handleTogglePauseHighlight,
    handleSaveHighlightEdit,
    handleDeleteHighlight,
    handlePostHighlightDirect,
  };
}

"use client";

import React from "react";
import type { AdminTab } from "../AdminLayoutAndCampaignTabs";
import type { DirectAdFormState } from "../AdminDirectPostTab";
import { uploadAdminMediaAsset } from "../adminDirectUploadHelper";
import { validateScheduleRange } from "../directPost/scheduleDateUtils";

export const DEFAULT_DIRECT_AD_FORM: DirectAdFormState = {
  postStyle: "branded",
  customBrandName: "",
  customLogoUrl: "",
  adType: "business",
  industry: [],
  interest: [],
  impressions: 1000,
  campaignDays: 5,
  scheduledStartAt: "",
  scheduledEndAt: "",
  userFrequencyCap: 1,
  country: "Nigeria",
  state: "",
  gender: "both",
  employmentStatus: "employed",
  adMediaType: "text",
  adContent: "",
  actionPhone: "",
  actionWhatsapp: "",
  actionWebsite: "",
  actionEmail: "",
  actionIos: "",
  actionAndroid: "",
  actionWatchNow: "",
  enableReadMore: false,
  productName: "",
  productPrice: "",
  productCtaType: "buy_now",
  productCtaLink: "",
  enablePoll: false,
  pollQuestion: "",
  pollOptions: ["", ""],
  costPerImpression: 0,
  userEmail: "admin@paayh.com",
  targetBehaviorSegments: [],
  targetUserEmails: "",
};

export interface AdminAdCampaignParams {
  campaignActionLoading: string | null;
  setCampaignActionLoading: (v: string | null) => void;
  editAdData: any;
  setEditAdData: (d: any) => void;
  setPendingAds: React.Dispatch<React.SetStateAction<any[]>>;
  setActiveAds: React.Dispatch<React.SetStateAction<any[]>>;
  setPendingAdsCount: React.Dispatch<React.SetStateAction<number>>;
  setActiveAdsCount: React.Dispatch<React.SetStateAction<number>>;
  adForm: DirectAdFormState;
  setAdForm: React.Dispatch<React.SetStateAction<DirectAdFormState>>;
  adFormFiles: File[];
  setAdFormFiles: React.Dispatch<React.SetStateAction<File[]>>;
  adLogoFile: File | null;
  setAdLogoFile: React.Dispatch<React.SetStateAction<File | null>>;
  setUploading: (u: boolean) => void;
  handleRefresh: () => void;
  fetchOverviewStats: (fresh?: boolean) => void;
  handleTabChange: (tab: AdminTab) => void;
  alertDialog: (message: string, title?: string) => Promise<boolean | void>;
  confirmDialog: (message: string, title?: string, isDestructive?: boolean) => Promise<boolean>;
  promptDialog: (message: string, defaultValue?: string, title?: string) => Promise<string | null>;
}

export function useAdminAdCampaignActions(params: AdminAdCampaignParams) {
  const {
    campaignActionLoading,
    setCampaignActionLoading,
    editAdData,
    setEditAdData,
    setPendingAds,
    setActiveAds,
    setPendingAdsCount,
    setActiveAdsCount,
    adForm,
    setAdForm,
    adFormFiles,
    setAdFormFiles,
    adLogoFile,
    setAdLogoFile,
    setUploading,
    handleRefresh,
    fetchOverviewStats,
    handleTabChange,
    alertDialog,
    confirmDialog,
    promptDialog,
  } = params;

  const handleApproveAd = async (ad: any) => {
    if (campaignActionLoading) return;
    const isPaid = String(ad.payment_status || "").toLowerCase().trim() === "paid";
    const confirmed = await confirmDialog(
      `Are you sure you want to APPROVE this Ad campaign ("${ad.headline || ad.ad_content?.slice(0, 40) || ad.id}")? ${
        isPaid
          ? "It will go live immediately."
          : "The advertiser will have 3 days to complete payment and publish it live."
      }`,
      "Approve Ad Campaign",
      false
    );
    if (!confirmed) return;

    setCampaignActionLoading(`approve-ad-${ad.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve_ad", id: ad.id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Approval failed");

      setPendingAds((prev) =>
        prev.map((a) =>
          a.id === ad.id ? { ...a, admin_statement: `APPROVED:${new Date().toISOString()}` } : a
        )
      );

      handleRefresh();
      fetchOverviewStats(false);
    } catch (e: any) {
      await alertDialog(`Error approving ad: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleRejectAd = async (ad: any) => {
    if (campaignActionLoading) return;
    const feedback = await promptDialog(
      "Enter a reason or feedback for rejecting this Ad (the advertiser will see this to adjust their campaign):",
      "",
      "Reject Ad Campaign"
    );
    if (feedback === null) return;

    const confirmed = await confirmDialog(
      `Are you sure you want to REJECT this Ad campaign?\n\nReason to advertiser: "${feedback}"`,
      "Reject Ad Campaign",
      true
    );
    if (!confirmed) return;

    setCampaignActionLoading(`reject-ad-${ad.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "reject_ad",
          id: ad.id,
          payload: { statement: feedback, reason: feedback },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Rejection failed");

      setPendingAds((prev) =>
        prev.map((a) => (a.id === ad.id ? { ...a, admin_statement: `REJECTED:${feedback}` } : a))
      );

      handleRefresh();
      fetchOverviewStats(false);
    } catch (e: any) {
      await alertDialog(`Error rejecting campaign: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleTogglePauseAd = async (ad: any) => {
    if (campaignActionLoading) return;
    const targetState = !ad.is_paused;
    let statement: string | null = null;
    if (targetState) {
      statement = await promptDialog(
        "Enter a reason or statement for pausing this ad campaign (visible to the advertiser):",
        "",
        "Pause Ad Campaign"
      );
      if (statement === null) return;
    }

    const confirmed = await confirmDialog(
      `Are you sure you want to ${targetState ? "PAUSE" : "RESUME"} this Ad campaign?`,
      targetState ? "Pause Campaign" : "Resume Campaign",
      targetState
    );
    if (!confirmed) return;

    setCampaignActionLoading(`pause-ad-${ad.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: targetState ? "pause_ad" : "resume_ad",
          id: ad.id,
          payload: targetState ? { statement } : {},
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Update failed");

      const nextStatement = targetState ? (statement?.trim() || ad.admin_statement || null) : null;
      setActiveAds((prev) =>
        prev.map((a) =>
          a.id === ad.id ? { ...a, is_paused: targetState, admin_statement: nextStatement } : a
        )
      );
      setPendingAds((prev) =>
        prev.map((a) =>
          a.id === ad.id ? { ...a, is_paused: targetState, admin_statement: nextStatement } : a
        )
      );

      await alertDialog(`Ad campaign successfully ${targetState ? "paused" : "resumed"}!`, "Campaign Updated");
      handleRefresh();
      fetchOverviewStats(false);
    } catch (e: any) {
      await alertDialog(`Error pausing/resuming campaign: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleDeactivateAd = async (ad: any) => {
    if (campaignActionLoading) return;
    const reason = await promptDialog(
      "Enter a reason or statement for deactivating this ad campaign (visible to the advertiser):",
      "",
      "Deactivate Ad Campaign"
    );
    if (reason === null) return;

    const confirmed = await confirmDialog(
      `Are you sure you want to DEACTIVATE this Ad campaign? It will be stopped permanently.\n\nReason: "${reason}"`,
      "Deactivate Campaign",
      true
    );
    if (!confirmed) return;

    setCampaignActionLoading(`deactivate-ad-${ad.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "deactivate_ad",
          id: ad.id,
          payload: { statement: reason },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Deactivation failed");

      await alertDialog("Ad campaign deactivated successfully!", "Campaign Deactivated");
      handleRefresh();
      fetchOverviewStats(false);
    } catch (e: any) {
      await alertDialog(`Error deactivating campaign: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleSaveAdEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editAdData || !editAdData.id || campaignActionLoading) return;

    const editPayload: Record<string, any> = { ...editAdData };
    if (
      Object.prototype.hasOwnProperty.call(editPayload, "scheduled_start_at") ||
      Object.prototype.hasOwnProperty.call(editPayload, "scheduled_end_at")
    ) {
      const schedCheck = validateScheduleRange(
        editPayload.scheduled_start_at,
        editPayload.scheduled_end_at
      );
      if (!schedCheck.ok) {
        await alertDialog(schedCheck.error, "Validation Error");
        return;
      }
      if (Object.prototype.hasOwnProperty.call(editPayload, "scheduled_start_at")) {
        editPayload.scheduled_start_at = schedCheck.startIso;
      }
      if (Object.prototype.hasOwnProperty.call(editPayload, "scheduled_end_at")) {
        editPayload.scheduled_end_at = schedCheck.endIso;
      }
    }

    setCampaignActionLoading(`edit-ad-${editAdData.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_ad_edit",
          id: editAdData.id,
          payload: editPayload,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Update failed");

      await alertDialog("Ad campaign details updated successfully!", "Campaign Saved");
      setEditAdData(null);
      handleRefresh();
    } catch (e: any) {
      await alertDialog(`Error updating campaign details: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handleDeleteAd = async (ad: any) => {
    if (campaignActionLoading) return;
    const bmCount = Math.max(0, Number(ad?.bookmark_count ?? 0));
    const confirmed = await confirmDialog(
      `Are you sure you want to PERMANENTLY delete this Ad? All ${bmCount} bookmarked user save(s) for this ad will be cleared.`,
      "Delete Ad Campaign",
      true
    );
    if (!confirmed) {
      return;
    }

    setCampaignActionLoading(`delete-ad-${ad.id}`);
    try {
      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete_ad", id: ad.id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Deletion failed");

      setPendingAds((prev) => prev.filter((a) => a.id !== ad.id));
      setActiveAds((prev) => prev.filter((a) => a.id !== ad.id));
      setPendingAdsCount((c) => Math.max(0, c - 1));
      setActiveAdsCount((c) => Math.max(0, c - 1));

      await alertDialog("Ad campaign deleted permanently.", "Ad Deleted");
      handleRefresh();
      fetchOverviewStats(false);
    } catch (e: any) {
      await alertDialog(`Error deleting ad: ${e.message}`, "Error");
    } finally {
      setCampaignActionLoading(null);
    }
  };

  const handlePostAdDirect = async (e: React.FormEvent) => {
    e.preventDefault();

    const cleanContent = adForm.adContent.trim();
    if (cleanContent.length < 3) {
      await alertDialog("Ad content must be at least 3 characters.", "Validation Error");
      return;
    }
    if (!adForm.userEmail || !adForm.userEmail.includes("@")) {
      await alertDialog("Please provide a valid publisher email address.", "Validation Error");
      return;
    }
    if (adForm.impressions < 10) {
      await alertDialog("Target impressions must be at least 10.", "Validation Error");
      return;
    }
    if (adForm.campaignDays < 1) {
      await alertDialog("Campaign days must be at least 1.", "Validation Error");
      return;
    }

    const directSchedCheck = validateScheduleRange(
      adForm.scheduledStartAt,
      adForm.scheduledEndAt
    );
    if (!directSchedCheck.ok) {
      await alertDialog(directSchedCheck.error, "Validation Error");
      return;
    }

    if (adForm.adMediaType !== "text" && adFormFiles.length === 0) {
      await alertDialog("Please select at least one media file to upload.", "Media Required");
      return;
    }

    const isPlain = adForm.postStyle === "plain";
    let cleanPollOptions: string[] = [];
    if (!isPlain && adForm.enablePoll) {
      const q = adForm.pollQuestion.trim();
      cleanPollOptions = adForm.pollOptions.map((o) => o.trim()).filter(Boolean);
      if (q.length < 3 || q.length > 180) {
        await alertDialog(
          "Poll question must be between 3 and 180 characters.",
          "Poll Validation Error"
        );
        return;
      }
      if (cleanPollOptions.length < 2 || cleanPollOptions.length > 5) {
        await alertDialog(
          "Interactive Poll requires between 2 and 5 non-empty options.",
          "Poll Validation Error"
        );
        return;
      }
    }

    setUploading(true);
    const adId = crypto.randomUUID();

    try {
      const mediaUploadPromise =
        adFormFiles.length > 0
          ? Promise.all(
              adFormFiles.map((file, i) =>
                uploadAdminMediaAsset(file, "ad-media", `${adId}_${i}`)
              )
            ).then((urls) => {
              const mediaUrls = urls.filter(Boolean);
              return mediaUrls.length > 0 ? mediaUrls.join(",") : null;
            })
          : Promise.resolve<string | null>(null);

      const logoUploadPromise = !isPlain
        ? adLogoFile
          ? uploadAdminMediaAsset(adLogoFile, "ad-media", `${adId}_logo`).then(
              (url) => url || null
            )
          : Promise.resolve<string | null>(adForm.customLogoUrl.trim() || null)
        : Promise.resolve<string | null>(null);

      const [mediaUrlString, resolvedLogoUrl] = await Promise.all([
        mediaUploadPromise,
        logoUploadPromise,
      ]);

      const cleanBrandName = !isPlain
        ? adForm.customBrandName.trim().replace(/^@+/, "").trim() || null
        : null;

      const actionButtons: string[] = [];
      if (!isPlain) {
        if (adForm.actionPhone.trim()) actionButtons.push("phone");
        if (adForm.actionWhatsapp.trim()) actionButtons.push("whatsapp");
        if (adForm.actionWebsite.trim()) actionButtons.push("website");
        if (adForm.actionEmail.trim()) actionButtons.push("email");
        if (adForm.actionIos.trim()) actionButtons.push("ios");
        if (adForm.actionAndroid.trim()) actionButtons.push("android");
        if (adForm.actionWatchNow.trim()) actionButtons.push("watch_now");
        if (adForm.enableReadMore) actionButtons.push("read_more");
        if (adForm.enablePoll) actionButtons.push("poll");
      }

      const adPayload = {
        id: adId,
        post_style: adForm.postStyle,
        custom_brand_name: cleanBrandName,
        custom_logo_url: resolvedLogoUrl,
        custom_sponsor_name: cleanBrandName,
        custom_sponsor_logo: resolvedLogoUrl,
        user_email: adForm.userEmail.toLowerCase().trim(),
        ad_content: cleanContent,
        ad_type: adForm.adType,
        ad_media_type: adForm.adMediaType,
        ad_media: mediaUrlString,
        ad_media_url: mediaUrlString,
        industry: Array.isArray(adForm.industry) ? adForm.industry : [],
        interest: Array.isArray(adForm.interest) ? adForm.interest : [],
        country: adForm.country || null,
        state: adForm.state || null,
        gender: adForm.gender || "both",
        employment_status: adForm.employmentStatus || null,
        targeting_all:
          (!adForm.industry || adForm.industry.length === 0) &&
          (!adForm.interest || adForm.interest.length === 0) &&
          !adForm.country?.trim() &&
          !adForm.state?.trim() &&
          (!adForm.gender || adForm.gender === "both" || adForm.gender === "all") &&
          !adForm.employmentStatus?.trim(),
        impressions: adForm.impressions,
        campaign_days: adForm.campaignDays,
        scheduled_start_at: directSchedCheck.startIso,
        scheduled_end_at: directSchedCheck.endIso,
        daily_impression_cap: Math.ceil(adForm.impressions / Math.max(1, adForm.campaignDays)),
        daily_impression_count: 0,
        user_frequency_cap: adForm.userFrequencyCap,
        ad_action_buttons: actionButtons,
        action_phone: !isPlain && adForm.actionPhone.trim() ? adForm.actionPhone.trim() : null,
        action_whatsapp:
          !isPlain && adForm.actionWhatsapp.trim() ? adForm.actionWhatsapp.trim() : null,
        action_website:
          !isPlain && adForm.actionWebsite.trim() ? adForm.actionWebsite.trim() : null,
        action_email: !isPlain && adForm.actionEmail.trim() ? adForm.actionEmail.trim() : null,
        action_ios: !isPlain && adForm.actionIos.trim() ? adForm.actionIos.trim() : null,
        action_android:
          !isPlain && adForm.actionAndroid.trim() ? adForm.actionAndroid.trim() : null,
        action_watch_now:
          !isPlain && adForm.actionWatchNow.trim() ? adForm.actionWatchNow.trim() : null,
        product_name:
          !isPlain && adForm.adType === "product_sales" && adForm.productName.trim()
            ? adForm.productName.trim()
            : null,
        product_price:
          !isPlain && adForm.adType === "product_sales" && adForm.productPrice.trim()
            ? adForm.productPrice.trim()
            : null,
        product_cta_type:
          !isPlain && adForm.adType === "product_sales" && adForm.productCtaLink.trim()
            ? adForm.productCtaType
            : null,
        product_cta_link:
          !isPlain && adForm.adType === "product_sales" && adForm.productCtaLink.trim()
            ? adForm.productCtaLink.trim()
            : null,
        enable_poll: !isPlain && adForm.enablePoll,
        poll_question: !isPlain && adForm.enablePoll ? adForm.pollQuestion.trim() : null,
        poll_options: !isPlain && adForm.enablePoll ? cleanPollOptions : [],
        target_behavior_segments: Array.isArray(adForm.targetBehaviorSegments)
          ? adForm.targetBehaviorSegments
          : [],
        target_user_emails: adForm.targetUserEmails || "",
        cost_per_impression: 0,
        total_cost: 0,
        impression_count: 0,
        seen_users: [],
      };

      const res = await fetch("/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "direct_post_ad", payload: adPayload }),
      });

      const resJson = await res.json();
      if (!res.ok) {
        throw new Error(resJson.error || "Failed to publish ad directly");
      }

      await alertDialog(
        resJson.message || "Ad published directly to active feed!",
        "Published Live"
      );
      setAdForm({
        ...DEFAULT_DIRECT_AD_FORM,
        userEmail: adForm.userEmail || "admin@paayh.com",
      });
      setAdFormFiles([]);
      setAdLogoFile(null);
      fetchOverviewStats(true);
      handleTabChange("active-ads");
    } catch (e: any) {
      await alertDialog(`Direct posting error: ${e.message}`, "Publish Failed");
    } finally {
      setUploading(false);
    }
  };

  const toggleIndustryFormSelection = (item: string) => {
    setAdForm((prev) => {
      const list = prev.industry;
      const updated = list.includes(item)
        ? list.filter((v: string) => v !== item)
        : [...list, item];
      return { ...prev, industry: updated };
    });
  };

  const toggleInterestFormSelection = (item: string) => {
    setAdForm((prev) => {
      const list = prev.interest;
      const updated = list.includes(item)
        ? list.filter((v: string) => v !== item)
        : [...list, item];
      return { ...prev, interest: updated };
    });
  };

  return {
    handleApproveAd,
    handleRejectAd,
    handleTogglePauseAd,
    handleDeactivateAd,
    handleSaveAdEdit,
    handleDeleteAd,
    handlePostAdDirect,
    toggleIndustryFormSelection,
    toggleInterestFormSelection,
  };
}

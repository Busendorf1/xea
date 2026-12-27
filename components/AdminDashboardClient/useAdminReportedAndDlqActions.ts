"use client";

import { useCallback, useEffect, useRef } from "react";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import { showAppleAlert } from "@/components/ui/AppleAlert";

interface UseAdminReportedAndDlqActionsParams {
  reportedAds: any[];
  setReportedAds: (r: any[]) => void;
  reportedAdsPage: number;
  setReportedAdsCount: (c: number) => void;
  setLoading: (l: boolean) => void;
  setInspectLoading: (l: boolean) => void;
  setInspectingAd: (a: any) => void;
  adActionLoading: string | null;
  setAdActionLoading: (l: string | null) => void;
  reportedAdsSearch: string;
  setDlqLoading: (l: boolean) => void;
  setDlqJobs: (j: any[]) => void;
  setDlqCount: (c: number) => void;
  setDlqActionStatus: (s: string) => void;
}

export function useAdminReportedAndDlqActions({
  reportedAds,
  setReportedAds,
  reportedAdsPage,
  setReportedAdsCount,
  setLoading,
  setInspectLoading,
  setInspectingAd,
  adActionLoading,
  setAdActionLoading,
  reportedAdsSearch,
  setDlqLoading,
  setDlqJobs,
  setDlqCount,
  setDlqActionStatus,
}: UseAdminReportedAndDlqActionsParams) {
  const { alertDialog, confirmDialog, promptDialog } = useAdminDialog();
  const reportsSeqRef = useRef(0);
  const reportsAbortRef = useRef<AbortController | null>(null);
  const inspectSeqRef = useRef(0);
  const inspectAbortRef = useRef<AbortController | null>(null);
  const dlqSeqRef = useRef(0);
  const dlqAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      reportsAbortRef.current?.abort();
      inspectAbortRef.current?.abort();
      dlqAbortRef.current?.abort();
    };
  }, []);

  const fetchReportedAds = async (page: number, search: string = "", fresh = false, silent = false) => {
    reportsAbortRef.current?.abort();
    const controller = new AbortController();
    reportsAbortRef.current = controller;
    const seq = ++reportsSeqRef.current;

    if (!silent && reportedAds.length === 0) setLoading(true);
    try {
      const res = await fetch(
        `/api/admin/reports?page=${page}&search=${encodeURIComponent(search)}${
          fresh ? "&fresh=true" : ""
        }`,
        { cache: "no-store", signal: controller.signal }
      );
      const json = await res.json().catch(() => ({}));
      if (seq !== reportsSeqRef.current) return;
      if (res.ok && Array.isArray(json.reports)) {
        setReportedAds(json.reports);
        setReportedAdsCount(typeof json.count === "number" ? json.count : json.reports.length);
      } else {
        showAppleAlert(json?.error || `Failed to load Ad Guard reports (HTTP ${res.status}).`, "error");
        if (reportedAds.length === 0) {
          setReportedAds([]);
        }
      }
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== reportsSeqRef.current) return;
      console.error("Error fetching reported ads:", e);
      showAppleAlert("Network error while loading Ad Guard reports.", "error");
      if (reportedAds.length === 0) setReportedAds([]);
    } finally {
      if (seq === reportsSeqRef.current && !silent) setLoading(false);
    }
  };

  const handleInspectAd = async (adId: string) => {
    if (!adId) return;
    inspectAbortRef.current?.abort();
    const controller = new AbortController();
    inspectAbortRef.current = controller;
    const seq = ++inspectSeqRef.current;

    setInspectLoading(true);
    try {
      const res = await fetch(`/api/admin/ad-details?id=${encodeURIComponent(adId.trim())}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (seq !== inspectSeqRef.current) return;
      if (res.ok && json.ad) {
        setInspectingAd(json.ad);
      } else {
        showAppleAlert(json.error || `Ad campaign '${adId}' was not found.`, "error");
      }
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== inspectSeqRef.current) return;
      showAppleAlert("Failed to fetch ad details: " + e.message, "error");
    } finally {
      if (seq === inspectSeqRef.current) setInspectLoading(false);
    }
  };

  const handleDeactivateReportedAd = async (adId: string, reportId: string) => {
    if (adActionLoading) return;
    const confirmed = await confirmDialog(
      `Are you sure you want to deactivate ad ${adId} for all users?`,
      "Deactivate Reported Ad",
      true
    );
    if (!confirmed) return;

    const statement = await promptDialog(
      "Reason for deactivating this ad (visible to advertiser):",
      "Deactivated by Admin due to user content reports",
      "Deactivate Reported Ad"
    );
    if (statement === null) return;

    setAdActionLoading(`deactivate-${reportId || adId}`);
    try {
      const res = await fetch("/api/admin/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "deactivate_ad",
          adId,
          reportId,
          statement,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `Failed (HTTP ${res.status})`);
      await alertDialog(
        json.message || "Ad campaign deactivated successfully for all users!",
        "Campaign Deactivated"
      );
      fetchReportedAds(reportedAdsPage, reportedAdsSearch, true);
    } catch (e: any) {
      await alertDialog("Failed to deactivate ad: " + e.message, "Error");
    } finally {
      setAdActionLoading(null);
    }
  };

  const handleBlockReportedAdvertiser = async (advertiserEmail: string, reportId: string) => {
    if (adActionLoading) return;
    if (!advertiserEmail) {
      await alertDialog("No advertiser email associated with this report.", "Error");
      return;
    }

    const confirmed = await confirmDialog(
      `Are you sure you want to deactivate all active ads created by advertiser ${advertiserEmail} and permanently ban this advertiser account?`,
      "Block Advertiser & Deactivate Ads",
      true
    );
    if (!confirmed) return;

    const statement = await promptDialog(
      "Reason for banning advertiser and deactivating campaigns (visible to advertiser):",
      "Account suspended by Admin due to multiple content safety reports",
      "Block Advertiser Reason"
    );
    if (statement === null) return;

    setAdActionLoading(`block-${reportId || advertiserEmail}`);
    try {
      const res = await fetch("/api/admin/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "block_advertiser",
          advertiserEmail,
          reportId,
          statement,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `Failed (HTTP ${res.status})`);
      await alertDialog(
        json.message ||
          `All ads created by advertiser ${advertiserEmail} have been deactivated and the account has been banned.`,
        "Advertiser Blocked"
      );
      fetchReportedAds(reportedAdsPage, reportedAdsSearch, true);
    } catch (e: any) {
      await alertDialog("Failed to block advertiser: " + e.message, "Error");
    } finally {
      setAdActionLoading(null);
    }
  };

  const handleDismissReport = async (reportId: string) => {
    if (adActionLoading) return;
    const confirmed = await confirmDialog(
      "Are you sure you want to dismiss this report? The ad will remain active.",
      "Dismiss Report",
      false
    );
    if (!confirmed) return;

    setAdActionLoading(`dismiss-${reportId}`);
    try {
      const res = await fetch("/api/admin/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dismiss_report",
          reportId,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `Failed (HTTP ${res.status})`);
      await alertDialog("Report dismissed successfully.", "Report Dismissed");
      fetchReportedAds(reportedAdsPage, reportedAdsSearch, true);
    } catch (e: any) {
      await alertDialog("Failed to dismiss report: " + e.message, "Error");
    } finally {
      setAdActionLoading(null);
    }
  };

  const fetchDlqJobs = useCallback(async () => {
    dlqAbortRef.current?.abort();
    const controller = new AbortController();
    dlqAbortRef.current = controller;
    const seq = ++dlqSeqRef.current;

    try {
      setDlqLoading(true);
      const res = await fetch("/api/admin/queues", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (seq !== dlqSeqRef.current) return;
      if (res.ok) {
        const data = await res.json();
        if (seq !== dlqSeqRef.current) return;
        setDlqJobs(data.jobs || []);
        setDlqCount(data.count || 0);
      } else {
        const errData = await res.json().catch(() => ({}));
        if (seq !== dlqSeqRef.current) return;
        setDlqActionStatus(
          errData?.error || `Failed to fetch DLQ jobs (HTTP ${res.status}).`
        );
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || seq !== dlqSeqRef.current) return;
      console.error("Error fetching DLQ jobs:", err);
      setDlqActionStatus(`Failed to fetch DLQ jobs: ${err?.message || "Network error"}`);
    } finally {
      if (seq === dlqSeqRef.current) setDlqLoading(false);
    }
  }, [setDlqActionStatus, setDlqCount, setDlqJobs, setDlqLoading]);

  const handleRetryDlqAll = async () => {
    setDlqActionStatus("Retrying all failed jobs...");
    try {
      const res = await fetch("/api/admin/queues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry_all" }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const retried = Number(data.retriedCount || 0);
        const failed = Number(data.failedCount || 0);
        const unknown = Number(data.unknownQueueCount || 0);
        const truncNote = data.truncated ? " (batch capped at 500; retry again for remaining jobs)" : "";
        setDlqActionStatus(
          `Re-queued ${retried} failed job(s)${failed || unknown ? ` (${failed} failed, ${unknown} unknown queue)` : ""}${truncNote}.`
        );
        fetchDlqJobs();
      } else {
        setDlqActionStatus(data?.error || `Retry failed (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      setDlqActionStatus(`Retry failed: ${err?.message || "Network error"}`);
    }
  };

  const handleRetryDlqSingle = async (jobId: string) => {
    try {
      const res = await fetch("/api/admin/queues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry_job", jobId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setDlqActionStatus(`Re-queued job ${jobId}.`);
        fetchDlqJobs();
      } else {
        setDlqActionStatus(data?.error || `Failed to retry job ${jobId} (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      console.error("Single job retry failed:", err);
      setDlqActionStatus(`Single job retry failed: ${err?.message || "Network error"}`);
    }
  };

  const handleClearDlqAll = async () => {
    const confirmed = await confirmDialog(
      "Are you sure you want to clear all DLQ records?",
      "Clear Dead-Letter Queue",
      true
    );
    if (!confirmed) return;
    try {
      const res = await fetch("/api/admin/queues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear_all" }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setDlqActionStatus("Dead-letter queue cleared.");
        fetchDlqJobs();
      } else {
        setDlqActionStatus(data?.error || `Failed to clear DLQ (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      console.error("Clear DLQ failed:", err);
      setDlqActionStatus(`Clear DLQ failed: ${err?.message || "Network error"}`);
    }
  };

  return {
    fetchReportedAds,
    handleInspectAd,
    handleDeactivateReportedAd,
    handleBlockReportedAdvertiser,
    handleDismissReport,
    fetchDlqJobs,
    handleRetryDlqAll,
    handleRetryDlqSingle,
    handleClearDlqAll,
  };
}

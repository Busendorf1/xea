"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Button from "@/components/ui/Button";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import {
  AD_CREDIT_AD_CATEGORIES,
  AD_CREDIT_CATEGORY_META,
  type AdCreditRecipientCategory,
  buildAdCreditNotificationContent,
  computeAdCreditReachSummary,
} from "@/lib/ads/adCredits";
import { GLOBAL_COUNTRIES } from "@/lib/utils/globalCountries";
import styles from "./AdminAdCreditsTab.module.css";

interface AdCreditSettings {
  new_signup_enabled: boolean;
  new_signup_total_attentions: number;
  new_signup_frequency_cap: number;
  new_signup_campaign_days: number;
  new_signup_expires_in_days: number | null;
  global_reset_epoch: number;
  global_reset_at: string | null;
}

interface AdCreditProgram {
  id: string;
  target_type: string;
  filter_params: Record<string, any>;
  total_attentions: number;
  frequency_cap: number;
  campaign_days: number;
  expires_at: string | null;
  reset_epoch: number;
  is_active: boolean;
  note: string | null;
  issued_by: string;
  created_at: string;
}

interface RecentCreditCampaign {
  id: string;
  userEmail?: string;
  adLabel?: string;
  status: "active" | "completed";
  summary: {
    deliveryPercent: number;
    attentionsDelivered: number;
    attentionsGoal: number;
    uniquePeopleReached: number;
    isEstimatedUnique: boolean;
    totalActions: number;
    ctrPercent: number;
    performanceTier: string;
    durationLabel: string;
  };
}

interface UnusedUserCredit {
  id: string;
  user_email: string;
  source: string;
  total_attentions: number;
  frequency_cap: number;
  campaign_days: number;
  expires_at: string | null;
  created_at: string;
}

export default function AdminAdCreditsTab() {
  const { confirmDialog } = useAdminDialog();
  const [loading, setLoading] = useState(true);
  const [activeAction, setActiveAction] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const isBusy = loading || activeAction !== null;

  const [settings, setSettings] = useState<AdCreditSettings>({
    new_signup_enabled: false,
    new_signup_total_attentions: 100,
    new_signup_frequency_cap: 1,
    new_signup_campaign_days: 3,
    new_signup_expires_in_days: 14,
    global_reset_epoch: 0,
    global_reset_at: null,
  });
  const [programs, setPrograms] = useState<AdCreditProgram[]>([]);
  const [recentCreditCampaigns, setRecentCreditCampaigns] = useState<RecentCreditCampaign[]>([]);
  const [stats, setStats] = useState({
    totalCreditsIssued: 0,
    totalCreditsConsumed: 0,
    activeCreditCampaigns: 0,
    completedCreditCampaigns: 0,
    avgDeliveryPercent: 0,
    totalUniqueReach: 0,
  });

  // Issue form state
  const [targetType, setTargetType] = useState<AdCreditRecipientCategory>("specific_users");
  const [totalAttentions, setTotalAttentions] = useState("500");
  const [frequencyCap, setFrequencyCap] = useState("2");
  const [campaignDays, setCampaignDays] = useState("3");
  const [expiresInDays, setExpiresInDays] = useState("14");
  const [targetEmails, setTargetEmails] = useState("");
  const [daysWindow, setDaysWindow] = useState("30");
  const [adCategory, setAdCategory] = useState("business");
  const [minSpendNgn, setMinSpendNgn] = useState("25000");
  const [minReferrals, setMinReferrals] = useState("3");
  const [geoCountry, setGeoCountry] = useState("Nigeria");
  const [geoState, setGeoState] = useState("");
  const [note, setNote] = useState("");

  // Revoke single user's unused credit state
  const [revokeUserInput, setRevokeUserInput] = useState("");
  const [revokeReason, setRevokeReason] = useState("");
  const [lookupEmail, setLookupEmail] = useState<string | null>(null);
  const [unusedCredits, setUnusedCredits] = useState<UnusedUserCredit[]>([]);

  const loadData = useCallback(async (opts?: { manual?: boolean; manageBusy?: boolean; suppressErrorAlert?: boolean }) => {
    const manual = Boolean(opts?.manual);
    const manageBusy = opts?.manageBusy !== false;
    const suppressErrorAlert = Boolean(opts?.suppressErrorAlert);
    if (manual) {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      setActiveAction("refresh");
    }
    if (manageBusy) setLoading(true);
    try {
      const res = await fetch("/api/admin/ad-credits", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (!suppressErrorAlert) {
          showAppleAlert(
            data?.error || "Failed to load ad credits. Please try again.",
            "error",
            "Failed to Load"
          );
        }
        return;
      }
      if (data.settings) setSettings(data.settings);
      if (Array.isArray(data.programs)) setPrograms(data.programs);
      if (Array.isArray(data.recentCreditCampaigns)) setRecentCreditCampaigns(data.recentCreditCampaigns);
      if (data.stats) setStats((prev) => ({ ...prev, ...data.stats }));
      if (manual) {
        showAppleAlert("Ad credits data refreshed.", "success", "Refreshed");
      }
    } catch {
      if (!suppressErrorAlert) {
        showAppleAlert("Network error loading ad credits. Please try again.", "error", "Connection Error");
      }
    } finally {
      if (manageBusy) setLoading(false);
      if (manual) {
        inFlightRef.current = false;
        setActiveAction(null);
      }
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const selectedMeta = useMemo(
    () => AD_CREDIT_CATEGORY_META.find((c) => c.value === targetType) || AD_CREDIT_CATEGORY_META[0],
    [targetType]
  );

  const issueReach = useMemo(
    () =>
      computeAdCreditReachSummary({
        totalAttentions: Number(totalAttentions) || 0,
        frequencyCap: Number(frequencyCap) || 1,
        campaignDays: Number(campaignDays) || 1,
      }),
    [totalAttentions, frequencyCap, campaignDays]
  );

  const signupReach = useMemo(
    () =>
      computeAdCreditReachSummary({
        totalAttentions: Number(settings.new_signup_total_attentions) || 0,
        frequencyCap: Number(settings.new_signup_frequency_cap) || 1,
        campaignDays: Number(settings.new_signup_campaign_days) || 1,
      }),
    [settings]
  );

  const notifPreview = useMemo(
    () =>
      buildAdCreditNotificationContent({
        totalAttentions: issueReach.totalAttentions || 100,
        frequencyCap: issueReach.frequencyCap,
        campaignDays: issueReach.campaignDays,
        isNewSignup: targetType === "new_signups",
        expiresInDays: expiresInDays ? Number(expiresInDays) : null,
      }),
    [issueReach, targetType, expiresInDays]
  );

  const saveNewSignupSettings = async () => {
    if (inFlightRef.current || isBusy) return;
    inFlightRef.current = true;
    setActiveAction("save_signup");
    try {
      const res = await fetch("/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_new_signup_settings",
          enabled: settings.new_signup_enabled,
          totalAttentions: settings.new_signup_total_attentions,
          frequencyCap: settings.new_signup_frequency_cap,
          campaignDays: settings.new_signup_campaign_days,
          expiresInDays: settings.new_signup_expires_in_days ?? "",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        showAppleAlert(
          data?.error || "Could not save new sign-up settings.",
          "error",
          "Save Failed"
        );
        return;
      }
      if (data.settings) setSettings(data.settings);
      showAppleAlert(
        settings.new_signup_enabled
          ? "New sign-up auto ad credit is enabled."
          : "New sign-up auto ad credit is paused.",
        "success",
        "Settings Saved"
      );
    } catch {
      showAppleAlert(
        "Network error while saving new sign-up settings. Please try again.",
        "error",
        "Connection Error"
      );
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  };

  const handleIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current || isBusy) return;
    inFlightRef.current = true;
    setActiveAction("issue");
    try {
      if (targetType === "new_signups") {
        const prevSettings = settings;
        setSettings((prev) => ({
          ...prev,
          new_signup_enabled: true,
          new_signup_total_attentions: Number(totalAttentions) || 100,
          new_signup_frequency_cap: Number(frequencyCap) || 1,
          new_signup_campaign_days: Number(campaignDays) || 1,
          new_signup_expires_in_days: expiresInDays ? Number(expiresInDays) : null,
        }));
        const res = await fetch("/api/admin/ad-credits", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_new_signup_settings",
            enabled: true,
            totalAttentions: Number(totalAttentions),
            frequencyCap: Number(frequencyCap),
            campaignDays: Number(campaignDays),
            expiresInDays: expiresInDays ? Number(expiresInDays) : "",
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.success === false) {
          setSettings(prevSettings);
          showAppleAlert(
            data?.error || "Failed to configure new sign-up credit.",
            "error",
            "Auto-Grant Failed"
          );
          return;
        }
        if (data.settings) setSettings(data.settings);
        showAppleAlert(
          "New sign-up auto-grant updated and enabled.",
          "success",
          "Auto-Grant Saved"
        );
        return;
      }

      if (targetType === "specific_users") {
        const res = await fetch("/api/admin/ad-credits", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "issue_specific",
            targetEmails,
            totalAttentions: Number(totalAttentions),
            frequencyCap: Number(frequencyCap),
            campaignDays: Number(campaignDays),
            expiresInDays: expiresInDays ? Number(expiresInDays) : "",
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.success === false) {
          showAppleAlert(
            data?.error || "Failed to issue ad credits.",
            "error",
            "Issue Failed"
          );
          return;
        }
        setTargetEmails("");
        showAppleAlert(
          `Issued ad credit to ${data.issuedCount} user(s)${data.skippedCount ? ` (${data.skippedCount} skipped)` : ""}.`,
          "success",
          "Ad Credit Issued"
        );
        await loadData({ manageBusy: false, suppressErrorAlert: true });
        return;
      }

      const res = await fetch("/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "issue_program",
          targetType,
          totalAttentions: Number(totalAttentions),
          frequencyCap: Number(frequencyCap),
          campaignDays: Number(campaignDays),
          expiresInDays: expiresInDays ? Number(expiresInDays) : "",
          daysWindow: Number(daysWindow),
          adCategory,
          minSpendNgn: Number(minSpendNgn),
          minReferrals: Number(minReferrals),
          country: geoCountry,
          state: geoState,
          note,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        showAppleAlert(
          data?.error || "Failed to create credit program.",
          "error",
          "Program Failed"
        );
        return;
      }
      setNote("");
      showAppleAlert(
        `Ad credit program published for "${selectedMeta.label}" (O(1) lazy claim, unmonetized audience only).`,
        "success",
        "Program Published"
      );
      await loadData({ manageBusy: false, suppressErrorAlert: true });
    } catch {
      showAppleAlert(
        "Network error while issuing ad credit. Please try again.",
        "error",
        "Connection Error"
      );
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  };

  const handleLookupUnusedCredits = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const q = revokeUserInput.trim();
    if (!q) {
      showAppleAlert("Enter a user email or @username first.", "error", "Input Required");
      return;
    }
    if (inFlightRef.current || isBusy) return;
    inFlightRef.current = true;
    setActiveAction("lookup_credit");
    try {
      const res = await fetch(`/api/admin/ad-credits?lookup=${encodeURIComponent(q)}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLookupEmail(null);
        setUnusedCredits([]);
        showAppleAlert(
          data?.error || "Could not find unused ad credits for that user.",
          "error",
          "Lookup Failed"
        );
        return;
      }
      const found = Array.isArray(data.unusedCredits) ? (data.unusedCredits as UnusedUserCredit[]) : [];
      setLookupEmail(data.lookupEmail || q.toLowerCase());
      setUnusedCredits(found);
      if (found.length === 0) {
        showAppleAlert(
          `No unused ad credit found for ${data.lookupEmail || q}. Already-used credits cannot be revoked.`,
          "info",
          "No Unused Credits"
        );
      }
    } catch {
      showAppleAlert(
        "Network error looking up user ad credits. Please try again.",
        "error",
        "Connection Error"
      );
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  };

  const handleRevokeSingleCredit = async (credit: UnusedUserCredit) => {
    if (inFlightRef.current || isBusy) return;
    const confirmed = await confirmDialog(
      `Revoke ${credit.user_email}'s unused ad credit (${credit.total_attentions.toLocaleString()} attentions, ${credit.frequency_cap}x / ${credit.campaign_days}d)? Already-used credits cannot be revoked.`,
      "Revoke Unused Ad Credit?",
      true
    );
    if (!confirmed || inFlightRef.current) return;
    inFlightRef.current = true;
    setActiveAction(`revoke:${credit.id}`);
    try {
      const res = await fetch("/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revoke_user_credit",
          targetUser: credit.user_email,
          creditId: credit.id,
          reason: revokeReason.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        showAppleAlert(
          data?.error || "Failed to revoke ad credit.",
          "error",
          "Revoke Failed"
        );
        return;
      }
      setUnusedCredits((prev) => prev.filter((item) => item.id !== credit.id));
      setRevokeReason("");
      showAppleAlert(
        data.message || `Revoked unused ad credit for ${credit.user_email}.`,
        "success",
        "Credit Revoked"
      );
      await loadData({ manageBusy: false, suppressErrorAlert: true });
    } catch {
      showAppleAlert(
        "Network error while revoking ad credit. Please try again.",
        "error",
        "Connection Error"
      );
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  };

  const handleResetAll = async () => {
    if (inFlightRef.current || isBusy) return;
    const confirmed = await confirmDialog(
      "Reset ALL unused ad credits globally? Already-published credit ads will continue finishing, and every unused credit from the current epoch will be invalidated immediately.",
      "Reset All Unused Ad Credits?",
      true
    );
    if (!confirmed || inFlightRef.current) return;
    inFlightRef.current = true;
    setActiveAction("reset_all");
    try {
      const res = await fetch("/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reset_all" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        showAppleAlert(
          data?.error || "Failed to reset credits.",
          "error",
          "Reset Failed"
        );
        return;
      }
      showAppleAlert(
        data.message || "All unused ad credits reset.",
        "success",
        "Credits Reset"
      );
      await loadData({ manageBusy: false, suppressErrorAlert: true });
    } catch {
      showAppleAlert(
        "Network error while resetting ad credits. Please try again.",
        "error",
        "Connection Error"
      );
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  };

  const handleDeactivate = async (programId: string) => {
    if (inFlightRef.current || isBusy) return;
    const confirmed = await confirmDialog(
      "Deactivate this ad credit program? Users will no longer be able to claim new credits from it.",
      "Deactivate Credit Program?",
      true
    );
    if (!confirmed || inFlightRef.current) return;
    inFlightRef.current = true;
    setActiveAction(`deactivate:${programId}`);
    try {
      const res = await fetch("/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "deactivate_program", programId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        showAppleAlert(
          data?.error || "Failed to deactivate program.",
          "error",
          "Deactivation Failed"
        );
        return;
      }
      showAppleAlert(
        "Ad credit program deactivated.",
        "success",
        "Program Deactivated"
      );
      await loadData({ manageBusy: false, suppressErrorAlert: true });
    } catch {
      showAppleAlert(
        "Network error while deactivating program. Please try again.",
        "error",
        "Connection Error"
      );
    } finally {
      inFlightRef.current = false;
      setActiveAction(null);
    }
  };

  return (
    <div className={styles.wrapper}>
      <div className={styles.headerRow}>
        <div>
          <h2 className={styles.title}>Ad Credits</h2>
          <p className={styles.subtitle}>
            Issue non-withdrawable, single-ad, one-time ad credits defined by attentions, frequency cap,
            and duration. Ads posted with credit deliver exclusively to unmonetized users, never enter rollover
            (they run until exhausted or expire when days end), and never touch withdrawable wallet balances.
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={loading || activeAction === "refresh"}
          disabled={isBusy}
          onClick={() => void loadData({ manual: true })}
        >
          Refresh
        </Button>
      </div>

      <div className={styles.statsRow}>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Credits Issued</div>
          <div className={styles.statValue}>{stats.totalCreditsIssued.toLocaleString()}</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Credits Redeemed</div>
          <div className={styles.statValue}>{stats.totalCreditsConsumed.toLocaleString()}</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Reset Epoch</div>
          <div className={styles.statValue}>#{settings.global_reset_epoch}</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>New Sign-Up Auto</div>
          <div className={styles.statValue}>{settings.new_signup_enabled ? "ON" : "OFF"}</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Active / Ended Ads</div>
          <div className={styles.statValue}>
            {stats.activeCreditCampaigns} / {stats.completedCreditCampaigns}
          </div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Avg Delivery %</div>
          <div className={styles.statValue}>{stats.avgDeliveryPercent}%</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statLabel}>Unique Reach</div>
          <div className={styles.statValue}>{stats.totalUniqueReach.toLocaleString()}</div>
        </div>
      </div>

      {/* Auto-Grant New Sign-Ups */}
      <div className={styles.card}>
        <fieldset className={styles.fieldset} disabled={isBusy}>
          <div className={styles.cardHeader}>
            <div>
              <h3 className={styles.cardTitle}>New Sign-Ups Auto-Grant</h3>
              <p className={styles.cardHint}>
                Automatically awards 1 free credit and welcome notification (with referral nudge) as each account is created.
              </p>
            </div>
            <label className={styles.toggleRow}>
              <input
                type="checkbox"
                checked={settings.new_signup_enabled}
                onChange={(e) => setSettings((p) => ({ ...p, new_signup_enabled: e.target.checked }))}
              />
              <span>{settings.new_signup_enabled ? "Enabled" : "Disabled"}</span>
            </label>
          </div>

          <div className={styles.grid}>
            <div className={styles.field}>
              <label className={styles.label}>Attentions</label>
              <input
                type="number"
                min={100}
                max={5000000}
                className={styles.input}
                value={settings.new_signup_total_attentions}
                onChange={(e) =>
                  setSettings((p) => ({ ...p, new_signup_total_attentions: Number(e.target.value) || 100 }))
                }
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>Frequency Cap (x)</label>
              <input
                type="number"
                min={1}
                max={100}
                className={styles.input}
                value={settings.new_signup_frequency_cap}
                onChange={(e) =>
                  setSettings((p) => ({ ...p, new_signup_frequency_cap: Number(e.target.value) || 1 }))
                }
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>Duration (Days)</label>
              <input
                type="number"
                min={1}
                max={90}
                className={styles.input}
                value={settings.new_signup_campaign_days}
                onChange={(e) =>
                  setSettings((p) => ({ ...p, new_signup_campaign_days: Number(e.target.value) || 1 }))
                }
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>Expiry Days (Optional)</label>
              <input
                type="number"
                min={1}
                max={365}
                placeholder="Never"
                className={styles.input}
                value={settings.new_signup_expires_in_days ?? ""}
                onChange={(e) =>
                  setSettings((p) => ({
                    ...p,
                    new_signup_expires_in_days: e.target.value ? Number(e.target.value) : null,
                  }))
                }
              />
            </div>
          </div>

          <div className={styles.previewBox}>
            Reach preview: <strong>{signupReach.totalAttentions.toLocaleString()} attentions</strong> at{" "}
            <strong>{signupReach.frequencyCap}x</strong> over <strong>{signupReach.campaignDays}d</strong> → ~
            <strong>{signupReach.estimatedUniqueReach.toLocaleString()}</strong> unique unmonetized users (~
            {signupReach.dailyAttentionPace.toLocaleString()} attentions/day).
          </div>

          <div className={styles.actionsRow}>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={activeAction === "save_signup"}
              disabled={isBusy}
              onClick={() => void saveNewSignupSettings()}
            >
              Save New Sign-Up Policy
            </Button>
          </div>
        </fieldset>
      </div>

      {/* Issue Credit Form */}
      <form className={styles.card} onSubmit={(e) => void handleIssue(e)}>
        <fieldset className={styles.fieldset} disabled={isBusy}>
        <div className={styles.cardHeader}>
          <div>
            <h3 className={styles.cardTitle}>Issue Ad Credits</h3>
            <p className={styles.cardHint}>{selectedMeta.description}</p>
          </div>
        </div>

        <div className={styles.grid}>
          <div className={styles.field}>
            <label className={styles.label}>Recipient Mode / Category</label>
            <select
              className={styles.select}
              value={targetType}
              onChange={(e) => setTargetType(e.target.value as AdCreditRecipientCategory)}
            >
              {AD_CREDIT_CATEGORY_META.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.field}>
            <label className={styles.label}>Total Attentions</label>
            <input
              type="number"
              min={100}
              max={5000000}
              className={styles.input}
              value={totalAttentions}
              onChange={(e) => setTotalAttentions(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label}>Frequency Cap (x)</label>
            <input
              type="number"
              min={1}
              max={100}
              className={styles.input}
              value={frequencyCap}
              onChange={(e) => setFrequencyCap(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label}>Duration (Days)</label>
            <input
              type="number"
              min={1}
              max={90}
              className={styles.input}
              value={campaignDays}
              onChange={(e) => setCampaignDays(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label}>Expiry Days (Optional)</label>
            <input
              type="number"
              min={1}
              max={365}
              placeholder="No expiry"
              className={styles.input}
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
            />
          </div>
        </div>

        {targetType === "specific_users" && (
          <div className={styles.field}>
            <label className={styles.label}>Emails (comma or newline separated, max 500)</label>
            <textarea
              className={styles.textarea}
              placeholder="user1@example.com, user2@example.com"
              value={targetEmails}
              onChange={(e) => setTargetEmails(e.target.value)}
              required
            />
          </div>
        )}

        {selectedMeta.needsDaysWindow && (
          <div className={styles.field}>
            <label className={styles.label}>Custom Days (X)</label>
            <input
              type="number"
              min={1}
              max={3650}
              className={styles.input}
              value={daysWindow}
              onChange={(e) => setDaysWindow(e.target.value)}
            />
          </div>
        )}

        {selectedMeta.needsAdCategory && (
          <div className={styles.field}>
            <label className={styles.label}>Ad Category</label>
            <select className={styles.select} value={adCategory} onChange={(e) => setAdCategory(e.target.value)}>
              {AD_CREDIT_AD_CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {selectedMeta.needsMinSpend && (
          <div className={styles.field}>
            <label className={styles.label}>Minimum Paid Spend (NGN)</label>
            <input
              type="number"
              min={100}
              className={styles.input}
              value={minSpendNgn}
              onChange={(e) => setMinSpendNgn(e.target.value)}
            />
          </div>
        )}

        {selectedMeta.needsMinReferrals && (
          <div className={styles.field}>
            <label className={styles.label}>Minimum Referrals (or Affiliate / Agent)</label>
            <input
              type="number"
              min={1}
              className={styles.input}
              value={minReferrals}
              onChange={(e) => setMinReferrals(e.target.value)}
            />
          </div>
        )}

        {selectedMeta.needsGeo && (
          <div className={styles.grid}>
            <div className={styles.field}>
              <label className={styles.label}>Country</label>
              <select className={styles.select} value={geoCountry} onChange={(e) => setGeoCountry(e.target.value)}>
                {GLOBAL_COUNTRIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div className={styles.field}>
              <label className={styles.label}>State / Region (Optional)</label>
              <input
                type="text"
                className={styles.input}
                placeholder="e.g. Lagos"
                value={geoState}
                onChange={(e) => setGeoState(e.target.value)}
              />
            </div>
          </div>
        )}

        {targetType !== "specific_users" && targetType !== "new_signups" && (
          <div className={styles.field}>
            <label className={styles.label}>Internal Note (Optional)</label>
            <input
              type="text"
              maxLength={240}
              className={styles.input}
              placeholder="e.g. Q1 reactivation grant"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        )}

        <div className={styles.previewBox}>
          Spread calculation: <strong>{issueReach.totalAttentions.toLocaleString()} attentions</strong> ÷{" "}
          <strong>{issueReach.frequencyCap}x cap</strong> ≈{" "}
          <strong>{issueReach.estimatedUniqueReach.toLocaleString()} unique unmonetized users</strong> over{" "}
          <strong>{issueReach.campaignDays} day{issueReach.campaignDays === 1 ? "" : "s"}</strong> (~
          {issueReach.dailyAttentionPace.toLocaleString()} attentions/day, ~{issueReach.perUserDailyPace} view/person/day).
        </div>

        <div className={styles.notifPreview}>
          <strong>Notification preview:</strong> {notifPreview.title} — {notifPreview.message}
        </div>

          <div className={styles.actionsRow}>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={activeAction === "issue"}
              disabled={isBusy}
            >
              {targetType === "new_signups" ? "Enable & Save Auto-Grant" : "Issue Ad Credit"}
            </Button>
          </div>
        </fieldset>
      </form>

      {/* Revoke a Specific User's Unused Ad Credit */}
      <form className={styles.card} onSubmit={(e) => void handleLookupUnusedCredits(e)}>
        <fieldset className={styles.fieldset} disabled={isBusy}>
          <div className={styles.cardHeader}>
            <div>
              <h3 className={styles.cardTitle}>Revoke a User&apos;s Unused Ad Credit</h3>
              <p className={styles.cardHint}>
                Look up a specific user by email or @username and revoke an unused credit immediately. Credits already spent on a campaign cannot be revoked.
              </p>
            </div>
          </div>

          <div className={styles.grid}>
            <div className={styles.field}>
              <label className={styles.label}>User Email or @Username</label>
              <input
                type="text"
                className={styles.input}
                placeholder="user@example.com or @username"
                value={revokeUserInput}
                onChange={(e) => setRevokeUserInput(e.target.value)}
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>Reason (Optional)</label>
              <input
                type="text"
                maxLength={180}
                className={styles.input}
                placeholder="e.g. Issued by mistake"
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
              />
            </div>
          </div>

          <div className={styles.actionsRow}>
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              loading={activeAction === "lookup_credit"}
              disabled={isBusy}
            >
              Find Unused Credit
            </Button>
          </div>

          {lookupEmail && unusedCredits.length > 0 && (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>User</th>
                    <th>Source</th>
                    <th>Attentions</th>
                    <th>Cap / Days</th>
                    <th>Expires</th>
                    <th>Issued</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {unusedCredits.map((c) => (
                    <tr key={c.id}>
                      <td>{c.user_email}</td>
                      <td>{c.source}</td>
                      <td>{Number(c.total_attentions || 0).toLocaleString()}</td>
                      <td>
                        {c.frequency_cap}x / {c.campaign_days}d
                      </td>
                      <td>{c.expires_at ? new Date(c.expires_at).toLocaleDateString() : "Never"}</td>
                      <td>{new Date(c.created_at).toLocaleDateString()}</td>
                      <td>
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          loading={activeAction === `revoke:${c.id}`}
                          disabled={isBusy}
                          onClick={() => void handleRevokeSingleCredit(c)}
                        >
                          Revoke
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </fieldset>
      </form>

      {/* Danger Zone: O(1) Global Reset */}
      <div className={`${styles.card} ${styles.dangerCard}`}>
        <div className={styles.cardHeader}>
          <div>
            <h3 className={styles.cardTitle}>Reset All Unused Ad Credits</h3>
            <p className={styles.cardHint}>
              Bumps the global reset epoch in O(1) — invalidates all unused credits immediately with zero user table scans. Already-published ads continue finishing.
              {settings.global_reset_at
                ? ` Last reset: ${new Date(settings.global_reset_at).toLocaleString()}.`
                : ""}
            </p>
          </div>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={activeAction === "reset_all"}
            disabled={isBusy}
            onClick={() => void handleResetAll()}
          >
            Reset All Unused Credits
          </Button>
        </div>
      </div>

      {/* Campaign Achievement Variance */}
      <div className={styles.card}>
        <h3 className={styles.cardTitle}>Recent Ad Credit Campaign Results</h3>
        <p className={styles.cardHint}>
          Each advertiser receives a tailored summary at the end of their duration based on their own delivery %, unique unmonetized reach, actions, and CTR.
        </p>
        {recentCreditCampaigns.length === 0 ? (
          <p className={styles.cardHint}>No ad-credit campaigns have launched yet.</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Advertiser</th>
                  <th>Status</th>
                  <th>Tier</th>
                  <th>Delivered</th>
                  <th>Unique Reach</th>
                  <th>Actions (CTR)</th>
                  <th>Duration Outcome</th>
                </tr>
              </thead>
              <tbody>
                {recentCreditCampaigns.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <div>{c.userEmail || "—"}</div>
                      {c.adLabel ? <div className={styles.cardHint}>{c.adLabel}</div> : null}
                    </td>
                    <td>
                      <span className={`${styles.pill} ${c.status === "completed" ? styles.pillMuted : ""}`}>
                        {c.status === "completed" ? "Ended" : "Live"}
                      </span>
                    </td>
                    <td>{c.summary.performanceTier}</td>
                    <td>
                      {c.summary.attentionsDelivered.toLocaleString()} / {c.summary.attentionsGoal.toLocaleString()} ({c.summary.deliveryPercent}%)
                    </td>
                    <td>
                      {c.summary.isEstimatedUnique ? "~" : ""}
                      {c.summary.uniquePeopleReached.toLocaleString()}
                    </td>
                    <td>
                      {c.summary.totalActions.toLocaleString()} ({c.summary.ctrPercent}%)
                    </td>
                    <td>{c.summary.durationLabel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Recent Programs */}
      <div className={styles.card}>
        <h3 className={styles.cardTitle}>Recent Credit Programs</h3>
        {programs.length === 0 ? (
          <p className={styles.cardHint}>No category/global ad credit programs issued yet.</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Target</th>
                  <th>Attentions</th>
                  <th>Cap / Days</th>
                  <th>Est. Reach</th>
                  <th>Status</th>
                  <th>Issued</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {programs.map((p) => {
                  const reach = computeAdCreditReachSummary({
                    totalAttentions: p.total_attentions,
                    frequencyCap: p.frequency_cap,
                    campaignDays: p.campaign_days,
                  });
                  return (
                    <tr key={p.id}>
                      <td>{p.target_type}</td>
                      <td>{p.total_attentions.toLocaleString()}</td>
                      <td>
                        {p.frequency_cap}x / {p.campaign_days}d
                      </td>
                      <td>~{reach.estimatedUniqueReach.toLocaleString()}</td>
                      <td>
                        <span className={`${styles.pill} ${p.is_active ? "" : styles.pillMuted}`}>
                          {p.is_active ? "Active" : "Inactive"}
                        </span>
                      </td>
                      <td>{new Date(p.created_at).toLocaleDateString()}</td>
                      <td>
                        {p.is_active && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            loading={activeAction === `deactivate:${p.id}`}
                            disabled={isBusy}
                            onClick={() => void handleDeactivate(p.id)}
                          >
                            Deactivate
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

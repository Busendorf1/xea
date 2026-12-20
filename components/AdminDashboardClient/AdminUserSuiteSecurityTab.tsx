"use client";

import React from "react";
import Button from "@/components/ui/Button";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import styles from "./adminStyles";

export interface AdminUserSuiteSecurityTabProps {
  activeUser: any;
  isMonetized: boolean;
  isSuspended: boolean | "" | null;
  isDeactivated: boolean;
  isAgent: boolean;
  isAgentBanned: boolean;
  userActionSubmitting: boolean;
  activeActionId?: string | null;
  customSuspensionDateTime: string;
  setCustomSuspensionDateTime: (v: string) => void;
  getBanRemainingText: (until: string | null) => string | null;
  handleToggleMonetization?: (user: any) => void;
  handleResetClicks?: (user: any, clicks: number) => void;
  handleSuspendUser: (user: any, hours: number) => void;
  handleCustomSuspend: () => void;
  setBanModalUser: (u: any) => void;
  setBanModalStatus: (s: "active" | "temp_banned" | "perm_banned" | "deactivated") => void;
  setBanModalReason: (r: string) => void;
  handleDeactivateAccount?: (user: any, deactivated: boolean) => void;
  handleBanAgent?: (
    user: any,
    options: {
      banType: "temp" | "perm" | "unban";
      days?: number;
      customUntil?: string;
      reason: string;
      detachFollowers?: boolean;
    }
  ) => void;
  handleToggleAgent?: (user: any, makeAgent: boolean) => void;
  handleRemoveAllFollowers?: (user: any) => void;
  userNetwork: any;
  userReferrals: any[];
  setAgencyBanType: (t: "temp" | "perm" | "unban") => void;
  setAgencyBanDays: (d: number) => void;
  setAgencyBanReason: (r: string) => void;
  setAgencyBanDetachFollowers: (df: boolean) => void;
  setShowAgencyBanDialog: (show: boolean) => void;
}

export function AdminUserSuiteSecurityTab({
  activeUser,
  isMonetized,
  isSuspended,
  isDeactivated,
  isAgent,
  isAgentBanned,
  userActionSubmitting,
  activeActionId,
  customSuspensionDateTime,
  setCustomSuspensionDateTime,
  getBanRemainingText,
  handleToggleMonetization,
  handleResetClicks,
  handleSuspendUser,
  handleCustomSuspend,
  setBanModalUser,
  setBanModalStatus,
  setBanModalReason,
  handleDeactivateAccount,
  handleBanAgent,
  handleToggleAgent,
  handleRemoveAllFollowers,
  userNetwork,
  userReferrals,
  setAgencyBanType,
  setAgencyBanDays,
  setAgencyBanReason,
  setAgencyBanDetachFollowers,
  setShowAgencyBanDialog,
}: AdminUserSuiteSecurityTabProps) {
  const { promptDialog } = useAdminDialog();
  return (
    <>
      {/* MONETIZATION CONTROLS */}
      <div className={styles.modalSectionCard}>
        <div className={styles.flexBetweenCenter}>
          <div>
            <h4 className={`${styles.modalSectionTitle} ${styles.m0Bold}`}>
              Monetization Tier: {isMonetized ? "MONETIZED" : "NOT MONETIZED"}
            </h4>
            <p className={styles.adminCls_47}>
              Ad Clicks Progress: <strong>{activeUser.monetization_clicks ?? 0} / 500</strong> clicks
            </p>
          </div>
          <div className={styles.flexGapSm}>
            <Button
              variant={isMonetized ? "danger" : "primary"}
              size="sm"
              loading={userActionSubmitting && activeActionId === `toggle-monetize-${activeUser.id}`}
              disabled={userActionSubmitting}
              onClick={() => handleToggleMonetization && handleToggleMonetization(activeUser)}
            >
              {isMonetized ? "Disable Monetization" : "Enable Monetization"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={userActionSubmitting && activeActionId === `reset-clicks-${activeUser.id}`}
              disabled={userActionSubmitting}
              onClick={async () => {
                const target = await promptDialog(
                  "Set monetization ad clicks count (e.g. 0 to reset, 500 to unlock):",
                  "500",
                  "Override Monetization Clicks"
                );
                if (target !== null) {
                  const n = parseInt(target, 10);
                  if (!isNaN(n)) handleResetClicks && handleResetClicks(activeUser, n);
                }
              }}
            >
              Override Clicks
            </Button>
          </div>
        </div>
      </div>

      {/* BAN TYPE 1: PLATFORM ACCOUNT BLOCK (TEMPORARY & PERMANENT ACCESS LOCK) */}
      <div className={styles.banTypeCard}>
        <div className={styles.banTypeHeader}>
          <span>1. Platform Account Block (Temporary &amp; Permanent Access Lock)</span>
          {(isSuspended || activeUser.ad_account_status === "temp_blocked" || activeUser.ad_account_status === "perm_banned") && (
            <span className={styles.suiteBadgeDanger}>
              {activeUser.ad_account_status === "perm_banned"
                ? "PERMANENTLY BLOCKED"
                : getBanRemainingText(activeUser.suspended_until) || "BLOCKED"}
            </span>
          )}
        </div>
        <p className={`${styles.adminCls_47} ${styles.fontSm}`}>
          Blocks this user temporarily or permanently from accessing Paayh on Web &amp; Mobile and displays a notice message until unblocked or expired.
        </p>

        {activeUser.ad_account_status === "perm_banned" ? (
          <div className={`${styles.statusAlertDanger} ${styles.mbSm}`}>
            Account is <strong>PERMANENTLY BLOCKED</strong>.
            {activeUser.ad_ban_reason ? ` Reason: ${activeUser.ad_ban_reason}` : ""}
          </div>
        ) : isSuspended || activeUser.ad_account_status === "temp_blocked" ? (
          <div className={`${styles.statusAlertDanger} ${styles.mbSm}`}>
            Account temporarily blocked until:{" "}
            <strong>{activeUser.suspended_until ? new Date(activeUser.suspended_until).toLocaleString() : "Admin review"}</strong>{" "}
            {activeUser.suspended_until ? `(${getBanRemainingText(activeUser.suspended_until)})` : ""}
            {activeUser.ad_ban_reason ? ` — Reason: ${activeUser.ad_ban_reason}` : ""}
          </div>
        ) : (
          <div className={`${styles.statusAlertSuccess} ${styles.mbSm}`}>
            Account access is active and unblocked.
          </div>
        )}

        <div className={styles.suspensionButtonGroup}>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={userActionSubmitting && activeActionId === `suspend-${activeUser.id}-2`}
            disabled={userActionSubmitting}
            onClick={() => handleSuspendUser(activeUser, 2)}
          >
            Block 2 Hrs
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={userActionSubmitting && activeActionId === `suspend-${activeUser.id}-24`}
            disabled={userActionSubmitting}
            onClick={() => handleSuspendUser(activeUser, 24)}
          >
            Block 24 Hrs
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={userActionSubmitting && activeActionId === `suspend-${activeUser.id}-72`}
            disabled={userActionSubmitting}
            onClick={() => handleSuspendUser(activeUser, 72)}
          >
            Block 3 Days
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={userActionSubmitting && activeActionId === `suspend-${activeUser.id}-168`}
            disabled={userActionSubmitting}
            onClick={() => handleSuspendUser(activeUser, 168)}
          >
            Block 7 Days
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={userActionSubmitting && activeActionId === `suspend-${activeUser.id}-720`}
            disabled={userActionSubmitting}
            onClick={() => handleSuspendUser(activeUser, 720)}
          >
            Block 30 Days
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={userActionSubmitting && activeActionId === `suspend-${activeUser.id}--1`}
            disabled={userActionSubmitting}
            onClick={() => handleSuspendUser(activeUser, -1)}
          >
            PERMANENT BLOCK
          </Button>
          {(activeUser.suspended_until ||
            activeUser.ad_account_status === "temp_blocked" ||
            activeUser.ad_account_status === "perm_banned") && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={userActionSubmitting && activeActionId === `suspend-${activeUser.id}-0`}
              disabled={userActionSubmitting}
              onClick={() => handleSuspendUser(activeUser, 0)}
            >
              Unblock User
            </Button>
          )}
        </div>

        {/* CUSTOM TEMPORARY SUSPENSION TIMER */}
        <div className={styles.customTimerRow}>
          <span className={styles.fontSmBold}>Custom Ban Expiry Timer:</span>
          <input
            type="datetime-local"
            className={`${styles.profileInput} ${styles.customDateInput}`}
            value={customSuspensionDateTime}
            onChange={(e) => setCustomSuspensionDateTime(e.target.value)}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={userActionSubmitting && activeActionId === `custom-suspend-${activeUser.id}`}
            disabled={userActionSubmitting}
            onClick={handleCustomSuspend}
          >
            Apply Exact Expiry
          </Button>
        </div>
      </div>

      {/* BAN TYPE 2: AD ACCOUNT RESTRICTION & DEACTIVATION */}
      <div className={styles.modalSectionCard}>
        <h4 className={styles.modalSectionTitle}>2. Ad Account Status &amp; Deactivation</h4>
        <div className={styles.flexBetweenCenter}>
          <div>
            <div className={styles.fontMd}>
              Status: <strong>{(activeUser.ad_account_status || "active").toUpperCase()}</strong>
            </div>
            {activeUser.ad_ban_reason && (
              <div className={styles.adminCls_44}>
                Reason: {activeUser.ad_ban_reason}
              </div>
            )}
          </div>
          <div className={styles.flexGapSm}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={userActionSubmitting}
              onClick={() => {
                setBanModalUser(activeUser);
                setBanModalStatus(activeUser.ad_account_status || "temp_banned");
                setBanModalReason(activeUser.ad_ban_reason || "");
              }}
            >
              Ad Ban / Restrict
            </Button>
            {isDeactivated ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={userActionSubmitting && activeActionId === `deactivate-${activeUser.id}`}
                disabled={userActionSubmitting}
                onClick={() => handleDeactivateAccount && handleDeactivateAccount(activeUser, false)}
              >
                Reactivate Account
              </Button>
            ) : (
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={userActionSubmitting && activeActionId === `deactivate-${activeUser.id}`}
                disabled={userActionSubmitting}
                onClick={() => handleDeactivateAccount && handleDeactivateAccount(activeUser, true)}
              >
                Deactivate Account
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* BAN TYPE 3: AGENCY PRIVILEGES & REFERRAL SANCTIONS */}
      <div className={styles.banTypeCard}>
        <div className={styles.banTypeHeader}>
          <span>3. Agency Privileges &amp; Referral Sanctions</span>
          {isAgentBanned ? (
            <span className={styles.suiteBadgeDanger}>AGENCY BANNED</span>
          ) : isAgent ? (
            <span className={styles.suiteBadgeSuccess}>OFFICIAL AGENT</span>
          ) : (
            <span className={styles.suiteBadgeMuted}>STANDARD USER</span>
          )}
        </div>
        <p className={`${styles.adminCls_47} ${styles.fontSm}`}>
          Manage agent authorization, address user complaints, revoke agency credentials, or place temporary/permanent bans preventing the user from generating referral revenue.
        </p>

        {isAgentBanned ? (
          <div className={`${styles.statusAlertDanger} ${styles.mbSm}`}>
            Agency privileges currently restricted.
            {activeUser.agent_ban_reason && <span> Reason: &quot;{activeUser.agent_ban_reason}&quot;</span>}
            {activeUser.agent_banned_until && (
              <div className={styles.mtXs}>
                Ban duration: {new Date(activeUser.agent_banned_until).getFullYear() > 2090
                  ? "Permanent Agency Disqualification"
                  : `Until ${new Date(activeUser.agent_banned_until).toLocaleString()}`}
              </div>
            )}
          </div>
        ) : isAgent ? (
          <div className={`${styles.statusAlertSuccess} ${styles.mbSm}`}>
            Account holds verified Agent status with active referral commissions.
          </div>
        ) : (
          <div className={`${styles.statusAlertSuccess} ${styles.mbSm} ${styles.standardUserNotice}`}>
            Standard user account. Not registered as an agent.
          </div>
        )}

        <div className={styles.suspensionButtonGroup}>
          {isAgentBanned ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={userActionSubmitting && activeActionId === `ban-agent-${activeUser.id}`}
              disabled={userActionSubmitting}
              onClick={() => handleBanAgent && handleBanAgent(activeUser, { banType: "unban", reason: "Administrative reinstatement" })}
            >
              Lift Agency Ban
            </Button>
          ) : (
            <>
              {isAgent && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  loading={userActionSubmitting && activeActionId === `toggle-agent-${activeUser.id}`}
                  disabled={userActionSubmitting}
                  onClick={() => handleToggleAgent && handleToggleAgent(activeUser, false)}
                  title="Revert user to standard account without a ban penalty"
                >
                  Revoke Agent Status
                </Button>
              )}
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={userActionSubmitting}
                onClick={() => {
                  setAgencyBanType("temp");
                  setAgencyBanDays(7);
                  setAgencyBanReason("Complaint / Policy violation investigation (7d)");
                  setAgencyBanDetachFollowers(false);
                  setShowAgencyBanDialog(true);
                }}
              >
                Ban 7 Days
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={userActionSubmitting}
                onClick={() => {
                  setAgencyBanType("temp");
                  setAgencyBanDays(30);
                  setAgencyBanReason("Confirmed violation / suspension (30d)");
                  setAgencyBanDetachFollowers(true);
                  setShowAgencyBanDialog(true);
                }}
              >
                Ban 30 Days
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={userActionSubmitting}
                onClick={() => {
                  setAgencyBanType("perm");
                  setAgencyBanReason("Severe violation / fraud / Permanent disqualification");
                  setAgencyBanDetachFollowers(true);
                  setShowAgencyBanDialog(true);
                }}
              >
                PERMANENT BAN
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={userActionSubmitting}
                onClick={() => {
                  setAgencyBanType("temp");
                  setAgencyBanDays(14);
                  setAgencyBanReason("");
                  setAgencyBanDetachFollowers(true);
                  setShowAgencyBanDialog(true);
                }}
              >
                Custom Agency Ban...
              </Button>
            </>
          )}
          {(userNetwork?.invites?.length > 0 || userReferrals.length > 0) && (
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={userActionSubmitting && activeActionId === `remove-followers-${activeUser.id}`}
              disabled={userActionSubmitting}
              onClick={() => handleRemoveAllFollowers && handleRemoveAllFollowers(activeUser)}
              title="Detach all followers from this agent"
            >
              Purge All Followers ({userNetwork?.invites?.length || userReferrals.length})
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

export default AdminUserSuiteSecurityTab;

"use client";

import React from "react";
import styles from "./adminStyles";
import Button from "@/components/ui/Button";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import { AdminUserSuiteDownlineCard } from "./AdminUserSuiteDownlineCard";
import { AdminUserSuiteProfileTab } from "./AdminUserSuiteProfileTab";
import { AdminUserSuiteStatementTab } from "./AdminUserSuiteStatementTab";
import { AdminUserSuiteSecurityTab } from "./AdminUserSuiteSecurityTab";
import { AdminUserSuiteCampaignInspectorModal } from "./AdminUserSuiteCampaignInspectorModal";
import { AdminUserSuiteAgencyBanModal } from "./AdminUserSuiteAgencyBanModal";
import { AdminUserSuiteHeader } from "./AdminUserSuiteHeader";
import {
  buildInitialProfileFormData,
  downloadUserSuiteExport,
  getBanRemainingText,
} from "./adminUserSuiteHelpers";
import { validatePhoneNumber } from "@/lib/utils/phoneFormat";

export interface AdminUserOperationsSuiteModalProps {
  selectedUser: any;
  setSelectedUser: (u: any) => void;
  userActionSubmitting: boolean;
  handleAdjustBalance: (user: any, amount: number) => void;
  handleSuspendUser: (user: any, hours: number) => void;
  handleDeleteUser: (user: any) => void;
  handleToggleMonetization?: (user: any) => void;
  handleUpdateUserProfile?: (user: any, updatedFields: Record<string, any>) => Promise<boolean>;
  handleUpdateSpecialRoles?: (user: any, roles: { isCareer: boolean; isAffiliate: boolean; affiliateRole?: string | null }) => void;
  handleToggleAgent?: (user: any, makeAgent: boolean) => void;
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
  handleRemoveFollower?: (user: any, refereeEmail: string, followerLabel?: string) => void;
  handleRemoveAllFollowers?: (user: any) => void;
  handleDetachUplineAgent?: (user: any, uplineLabel?: string) => void;
  handleDeactivateAccount?: (user: any, deactivated: boolean) => void;
  handleResetClicks?: (user: any, clicks: number) => void;
  setBanModalUser: (u: any) => void;
  setBanModalStatus: (s: "active" | "temp_banned" | "perm_banned" | "deactivated") => void;
  setBanModalReason: (r: string) => void;
  activeActionId?: string | null;
}

export function AdminUserOperationsSuiteModal({
  selectedUser,
  setSelectedUser,
  userActionSubmitting,
  activeActionId,
  handleAdjustBalance,
  handleSuspendUser,
  handleDeleteUser,
  handleToggleMonetization,
  handleUpdateUserProfile,
  handleUpdateSpecialRoles,
  handleToggleAgent,
  handleBanAgent,
  handleRemoveFollower,
  handleRemoveAllFollowers,
  handleDetachUplineAgent,
  handleDeactivateAccount,
  handleResetClicks,
  setBanModalUser,
  setBanModalStatus,
  setBanModalReason,
}: AdminUserOperationsSuiteModalProps) {
  const [activeTab, setActiveTab] = React.useState<"profile" | "statement" | "network" | "security">(
    (selectedUser?.initialTab as any) || "profile"
  );
  const [userDetails, setUserDetails] = React.useState<any>(null);
  const [userStatement, setUserStatement] = React.useState<any[]>([]);
  const [userNetwork, setUserNetwork] = React.useState<any>(null);
  const [userReferrals, setUserReferrals] = React.useState<any[]>([]);
  const [loadingDetails, setLoadingDetails] = React.useState(false);
  const [isEditingProfile, setIsEditingProfile] = React.useState(false);
  const [profileFormData, setProfileFormData] = React.useState<any>({});
  const [savingProfile, setSavingProfile] = React.useState(false);
  const [userCampaigns, setUserCampaigns] = React.useState<{
    ads: any[];
    activeAds: any[];
    news: any[];
    activeNews: any[];
  }>({ ads: [], activeAds: [], news: [], activeNews: [] });
  const [expandedCampaignType, setExpandedCampaignType] = React.useState<
    "ads" | "activeAds" | "news" | "activeNews" | null
  >(null);
  const [customSuspensionDateTime, setCustomSuspensionDateTime] = React.useState("");
  const [inspectingCampaignItem, setInspectingCampaignItem] = React.useState<{
    item: any;
    type: "ad" | "highlight";
  } | null>(null);
  const [showAgencyBanDialog, setShowAgencyBanDialog] = React.useState(false);
  const [agencyBanType, setAgencyBanType] = React.useState<"temp" | "perm" | "unban">("temp");
  const [agencyBanDays, setAgencyBanDays] = React.useState(30);
  const [agencyBanReason, setAgencyBanReason] = React.useState("");
  const [agencyBanDetachFollowers, setAgencyBanDetachFollowers] = React.useState(true);
  const [editingSpecialRoles, setEditingSpecialRoles] = React.useState(false);
  const [specialCareer, setSpecialCareer] = React.useState(false);
  const [specialAffiliate, setSpecialAffiliate] = React.useState(false);
  const [specialAffiliateRole, setSpecialAffiliateRole] = React.useState("");
  const { alertDialog } = useAdminDialog();
  const detailsSeqRef = React.useRef(0);
  const detailsAbortRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    return () => {
      detailsAbortRef.current?.abort();
    };
  }, []);

  const fetchDetails = React.useCallback((userId: string) => {
    detailsAbortRef.current?.abort();
    const controller = new AbortController();
    detailsAbortRef.current = controller;
    const seq = ++detailsSeqRef.current;

    setLoadingDetails(true);
    fetch(`/api/admin/users?type=user_details&userId=${encodeURIComponent(userId)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((res) => res.json())
      .then((data) => {
        if (seq !== detailsSeqRef.current) return;
        if (data.user) {
          setUserDetails(data.user);
          setSpecialCareer(Boolean(data.user.is_career));
          setSpecialAffiliate(Boolean(data.user.is_affiliate));
          setSpecialAffiliateRole(data.user.affiliate_role || "");
          setProfileFormData(buildInitialProfileFormData(data.user));
        }
        if (data.statement) setUserStatement(data.statement);
        if (data.network) setUserNetwork(data.network);
        if (data.referrals) setUserReferrals(data.referrals);
        if (data.campaigns) setUserCampaigns(data.campaigns);
      })
      .catch((err: any) => {
        if (err?.name === "AbortError" || seq !== detailsSeqRef.current) return;
        console.error("Error fetching user details in admin modal:", err);
      })
      .finally(() => {
        if (seq === detailsSeqRef.current) setLoadingDetails(false);
      });
  }, []);

  React.useEffect(() => {
    if (!selectedUser) {
      setUserDetails(null);
      setUserStatement([]);
      setUserNetwork(null);
      setUserReferrals([]);
      setIsEditingProfile(false);
      setActiveTab("profile");
      return;
    }

    setProfileFormData(buildInitialProfileFormData(selectedUser));
    setSpecialCareer(Boolean(selectedUser.is_career));
    setSpecialAffiliate(Boolean(selectedUser.is_affiliate));
    setSpecialAffiliateRole(selectedUser.affiliate_role || "");
    setEditingSpecialRoles(false);

    if (selectedUser.initialTab) {
      setActiveTab(selectedUser.initialTab);
    }
    fetchDetails(selectedUser.id);
  }, [selectedUser?.id, selectedUser?.initialTab, fetchDetails]);

  if (!selectedUser) return null;

  const activeUser = userDetails || selectedUser;
  const handleDownloadUserData = () =>
    downloadUserSuiteExport(activeUser, userStatement, userNetwork, userReferrals);

  const handleCustomSuspend = () => {
    if (!customSuspensionDateTime) {
      alertDialog("Please select an exact date and time for when the ban expires.", "Validation Error");
      return;
    }
    const targetMs = new Date(customSuspensionDateTime).getTime();
    const diffHours = (targetMs - Date.now()) / (1000 * 60 * 60);
    if (diffHours <= 0) {
      alertDialog("Selected expiration date must be in the future.", "Validation Error");
      return;
    }
    handleSuspendUser(activeUser, Math.round(diffHours));
  };

  const isMonetized = activeUser.monetized === "yes" || activeUser.monetized === true;
  const isSuspended = Boolean(
    activeUser.suspended_until && new Date(activeUser.suspended_until).getTime() > Date.now()
  );
  const isDeactivated = activeUser.ad_account_status === "deactivated";
  const isAgentBanned = Boolean(
    activeUser.is_agent_banned ||
      (activeUser.agent_banned_until && new Date(activeUser.agent_banned_until).getTime() > Date.now())
  );
  const isAgent = Boolean(activeUser.is_agent) && !isAgentBanned;

  const handleSaveProfile = async () => {
    if (!handleUpdateUserProfile) return;
    const payload = { ...profileFormData };
    const rawPhone = typeof payload.phone === "string" ? payload.phone.trim() : "";
    if (rawPhone) {
      const check = validatePhoneNumber(rawPhone, payload.country || activeUser.country);
      if (!check.ok) {
        alertDialog(check.error, "Validation Error");
        return;
      }
      payload.phone = check.normalized;
    } else {
      delete payload.phone;
    }
    setSavingProfile(true);
    const success = await handleUpdateUserProfile(activeUser, payload);
    setSavingProfile(false);
    if (success) {
      setIsEditingProfile(false);
      setUserDetails((prev: any) => ({ ...prev, ...payload }));
    }
  };

  return (
    <>
      {!inspectingCampaignItem && !showAgencyBanDialog && (
      <div role="presentation" className={styles.modalOverlay} onClick={() => setSelectedUser(null)}>
        <div
          className={`${styles.modalContent} ${styles.userSuiteModal}`}
          onClick={(e) => e.stopPropagation()}
        >
          <AdminUserSuiteHeader
            activeUser={activeUser}
            isMonetized={isMonetized}
            isSuspended={isSuspended}
            isDeactivated={isDeactivated}
            isAgent={isAgent}
            isAgentBanned={isAgentBanned}
            userActionSubmitting={userActionSubmitting}
            activeActionId={activeActionId}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            statementCount={userStatement.length}
            networkCount={userNetwork?.invitesCount ?? userReferrals.length}
            onClose={() => setSelectedUser(null)}
            handleToggleAgent={handleToggleAgent}
            handleBanAgent={handleBanAgent}
          />

          <div className={styles.userSuiteContent}>
            {activeTab === "profile" && (
              <AdminUserSuiteProfileTab
                activeUser={activeUser}
                isEditingProfile={isEditingProfile}
                setIsEditingProfile={setIsEditingProfile}
                profileFormData={profileFormData}
                setProfileFormData={setProfileFormData}
                savingProfile={savingProfile}
                userActionSubmitting={userActionSubmitting}
                handleDownloadUserData={handleDownloadUserData}
                handleSaveProfile={handleSaveProfile}
                specialCareer={specialCareer}
                setSpecialCareer={setSpecialCareer}
                specialAffiliate={specialAffiliate}
                setSpecialAffiliate={setSpecialAffiliate}
                specialAffiliateRole={specialAffiliateRole}
                setSpecialAffiliateRole={setSpecialAffiliateRole}
                editingSpecialRoles={editingSpecialRoles}
                setEditingSpecialRoles={setEditingSpecialRoles}
                handleUpdateSpecialRoles={handleUpdateSpecialRoles}
                expandedCampaignType={expandedCampaignType}
                setExpandedCampaignType={setExpandedCampaignType}
                userCampaigns={userCampaigns}
                setInspectingCampaignItem={setInspectingCampaignItem}
              />
            )}

            {activeTab === "statement" && (
              <AdminUserSuiteStatementTab
                activeUser={activeUser}
                userStatement={userStatement}
                loadingDetails={loadingDetails}
                userActionSubmitting={userActionSubmitting}
                activeActionId={activeActionId}
                fetchDetails={fetchDetails}
                handleAdjustBalance={handleAdjustBalance}
              />
            )}

            {activeTab === "network" && (
              <AdminUserSuiteDownlineCard
                activeUser={activeUser}
                userNetwork={userNetwork}
                userReferrals={userReferrals}
                isAgent={isAgent}
                isAgentBanned={isAgentBanned}
                userActionSubmitting={userActionSubmitting}
                handleBanAgent={handleBanAgent}
                handleToggleAgent={handleToggleAgent}
                handleRemoveFollower={handleRemoveFollower}
                handleRemoveAllFollowers={handleRemoveAllFollowers}
                handleDetachUplineAgent={handleDetachUplineAgent}
                setAgencyBanType={setAgencyBanType}
                setAgencyBanDays={setAgencyBanDays}
                setAgencyBanReason={setAgencyBanReason}
                setAgencyBanDetachFollowers={setAgencyBanDetachFollowers}
                setShowAgencyBanDialog={setShowAgencyBanDialog}
              />
            )}

            {activeTab === "security" && (
              <AdminUserSuiteSecurityTab
                activeUser={activeUser}
                isMonetized={isMonetized}
                isSuspended={isSuspended}
                isDeactivated={isDeactivated}
                isAgent={isAgent}
                isAgentBanned={isAgentBanned}
                userActionSubmitting={userActionSubmitting}
                activeActionId={activeActionId}
                customSuspensionDateTime={customSuspensionDateTime}
                setCustomSuspensionDateTime={setCustomSuspensionDateTime}
                getBanRemainingText={getBanRemainingText}
                handleToggleMonetization={handleToggleMonetization}
                handleResetClicks={handleResetClicks}
                handleSuspendUser={handleSuspendUser}
                handleCustomSuspend={handleCustomSuspend}
                setBanModalUser={setBanModalUser}
                setBanModalStatus={setBanModalStatus}
                setBanModalReason={setBanModalReason}
                handleDeactivateAccount={handleDeactivateAccount}
                handleBanAgent={handleBanAgent}
                handleToggleAgent={handleToggleAgent}
                handleRemoveAllFollowers={handleRemoveAllFollowers}
                userNetwork={userNetwork}
                userReferrals={userReferrals}
                setAgencyBanType={setAgencyBanType}
                setAgencyBanDays={setAgencyBanDays}
                setAgencyBanReason={setAgencyBanReason}
                setAgencyBanDetachFollowers={setAgencyBanDetachFollowers}
                setShowAgencyBanDialog={setShowAgencyBanDialog}
              />
            )}
          </div>

          <div className={styles.modalFooter}>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={activeActionId === `delete-user-${activeUser.id}`}
              disabled={userActionSubmitting}
              onClick={() => handleDeleteUser(activeUser)}
            >
              Delete Account Permanently
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={userActionSubmitting}
              onClick={() => setSelectedUser(null)}
            >
              Close Panel
            </Button>
          </div>
        </div>
      </div>
      )}

      <AdminUserSuiteCampaignInspectorModal
        inspectingCampaignItem={inspectingCampaignItem}
        onClose={() => setInspectingCampaignItem(null)}
      />

      <AdminUserSuiteAgencyBanModal
        open={showAgencyBanDialog}
        onClose={() => setShowAgencyBanDialog(false)}
        activeUser={activeUser}
        agencyBanType={agencyBanType}
        setAgencyBanType={setAgencyBanType}
        agencyBanDays={agencyBanDays}
        setAgencyBanDays={setAgencyBanDays}
        agencyBanReason={agencyBanReason}
        setAgencyBanReason={setAgencyBanReason}
        agencyBanDetachFollowers={agencyBanDetachFollowers}
        setAgencyBanDetachFollowers={setAgencyBanDetachFollowers}
        followersCount={userNetwork?.invites?.length || userReferrals.length}
        userActionSubmitting={userActionSubmitting}
        onAlertMissingReason={async () => {
          await alertDialog("Please enter a reason or complaint note for this ban.", "Reason Required");
        }}
        onConfirmBan={() => {
          setShowAgencyBanDialog(false);
          handleBanAgent &&
            handleBanAgent(activeUser, {
              banType: agencyBanType,
              days: agencyBanDays,
              reason: agencyBanReason.trim(),
              detachFollowers: agencyBanDetachFollowers,
            });
        }}
      />
    </>
  );
}

export default AdminUserOperationsSuiteModal;

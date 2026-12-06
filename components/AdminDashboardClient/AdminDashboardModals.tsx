"use client";

import React from "react";
import { AdminAdMediaBox } from "./AdminAdMediaBox";
import { AdminUserOperationsSuiteModal } from "./AdminUserOperationsSuiteModal";
import { EditAdCampaignModal } from "./modals/EditAdCampaignModal";
import { EditHighlightModal } from "./modals/EditHighlightModal";
import { ReplyTicketModal } from "./modals/ReplyTicketModal";
import { InspectReportedAdModal } from "./modals/InspectReportedAdModal";
import { AdvertiserBanModal } from "./modals/AdvertiserBanModal";

export { AdminAdMediaBox, AdminUserOperationsSuiteModal };

export interface AdminDashboardModalsProps {
  selectedUser: any;
  setSelectedUser: (u: any) => void;
  userActionSubmitting: boolean;
  handleAdjustBalance: (user: any, amount: number) => void;
  handleSuspendUser: (user: any, hours: number) => void;
  handleDeleteUser: (user: any) => void;
  handleToggleMonetization?: (user: any) => void;
  handleUpdateUserProfile?: (user: any, updatedFields: Record<string, any>) => Promise<boolean>;
  handleUpdateSpecialRoles?: (
    user: any,
    roles: { isCareer: boolean; isAffiliate: boolean; affiliateRole?: string | null }
  ) => void;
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
  editAdData: any;
  setEditAdData: (d: any) => void;
  handleSaveAdEdit: (e: React.FormEvent) => void;
  editHighlightData: any;
  setEditHighlightData: (d: any) => void;
  handleSaveHighlightEdit: (e: React.FormEvent) => void;
  interestsList: string[];
  replyingTicket: any;
  setReplyingTicket: (t: any) => void;
  replyText: string;
  setReplyText: (s: string) => void;
  replyLoading: boolean;
  handleReplyTicket: (id: string) => void;
  inspectingAd: any;
  setInspectingAd: (a: any) => void;
  handleDeactivateReportedAd: (adId: string, reportId: string) => void;
  banModalUser: any;
  setBanModalUser: (u: any) => void;
  banModalStatus: "active" | "temp_banned" | "perm_banned" | "deactivated";
  setBanModalStatus: (s: "active" | "temp_banned" | "perm_banned" | "deactivated") => void;
  banModalDays: number;
  setBanModalDays: (d: number) => void;
  banModalReason: string;
  setBanModalReason: (r: string) => void;
  banSubmitting: boolean;
  handleExecuteAdBan: () => void;
  activeActionId?: string | null;
}

export const AdminDashboardModals: React.FC<AdminDashboardModalsProps> = React.memo(
  function AdminDashboardModals({
    selectedUser,
    setSelectedUser,
    userActionSubmitting,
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
    editAdData,
    setEditAdData,
    handleSaveAdEdit,
    editHighlightData,
    setEditHighlightData,
    handleSaveHighlightEdit,
    interestsList,
    replyingTicket,
    setReplyingTicket,
    replyText,
    setReplyText,
    replyLoading,
    handleReplyTicket,
    inspectingAd,
    setInspectingAd,
    handleDeactivateReportedAd,
    banModalUser,
    setBanModalUser,
    banModalStatus,
    setBanModalStatus,
    banModalDays,
    setBanModalDays,
    banModalReason,
    setBanModalReason,
    banSubmitting,
    handleExecuteAdBan,
    activeActionId,
  }: AdminDashboardModalsProps) {
    return (
      <>
        <AdminUserOperationsSuiteModal
          selectedUser={selectedUser}
          setSelectedUser={setSelectedUser}
          userActionSubmitting={userActionSubmitting}
          activeActionId={activeActionId}
          handleAdjustBalance={handleAdjustBalance}
          handleSuspendUser={handleSuspendUser}
          handleDeleteUser={handleDeleteUser}
          handleToggleMonetization={handleToggleMonetization}
          handleUpdateUserProfile={handleUpdateUserProfile}
          handleUpdateSpecialRoles={handleUpdateSpecialRoles}
          handleToggleAgent={handleToggleAgent}
          handleBanAgent={handleBanAgent}
          handleRemoveFollower={handleRemoveFollower}
          handleRemoveAllFollowers={handleRemoveAllFollowers}
          handleDetachUplineAgent={handleDetachUplineAgent}
          handleDeactivateAccount={handleDeactivateAccount}
          handleResetClicks={handleResetClicks}
          setBanModalUser={setBanModalUser}
          setBanModalStatus={setBanModalStatus}
          setBanModalReason={setBanModalReason}
        />

        <EditAdCampaignModal
          editAdData={editAdData}
          setEditAdData={setEditAdData}
          handleSaveAdEdit={handleSaveAdEdit}
        />

        <EditHighlightModal
          editHighlightData={editHighlightData}
          setEditHighlightData={setEditHighlightData}
          handleSaveHighlightEdit={handleSaveHighlightEdit}
          interestsList={interestsList}
        />

        <ReplyTicketModal
          replyingTicket={replyingTicket}
          setReplyingTicket={setReplyingTicket}
          replyText={replyText}
          setReplyText={setReplyText}
          replyLoading={replyLoading}
          handleReplyTicket={handleReplyTicket}
        />

        <InspectReportedAdModal
          inspectingAd={inspectingAd}
          setInspectingAd={setInspectingAd}
          handleDeactivateReportedAd={handleDeactivateReportedAd}
        />

        <AdvertiserBanModal
          banModalUser={banModalUser}
          setBanModalUser={setBanModalUser}
          banModalStatus={banModalStatus}
          setBanModalStatus={setBanModalStatus}
          banModalDays={banModalDays}
          setBanModalDays={setBanModalDays}
          banModalReason={banModalReason}
          setBanModalReason={setBanModalReason}
          banSubmitting={banSubmitting}
          handleExecuteAdBan={handleExecuteAdBan}
        />
      </>
    );
  }
);

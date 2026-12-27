"use client";

import React from "react";
import { createPortal } from "react-dom";
import TransferSuccessModal, { TransferSuccessData } from "@/components/ui/TransferSuccessModal";
import WithdrawalModal from "./WithdrawalModal";
import SendMoneyModal from "./SendMoneyModal";
import type { UserProfile } from "./types";

interface DashboardModalsPortalProps {
  mounted: boolean;
  user: UserProfile;
  email: string;
  walletUnlockToken: string;
  showWithdrawModal: boolean;
  showSendMoneyModal: boolean;
  transferSuccessData: TransferSuccessData | null;
  formatCurrency: (amount: number | string) => string;
  onCloseWithdraw: () => void;
  onCloseSendMoney: () => void;
  onWithdrawUnlockExpired: () => void;
  onSendUnlockExpired: () => void;
  onCloseTransferSuccess: () => void;
  onTransferSuccess: (data: TransferSuccessData) => void;
  onUpdateWithdrawBalance: (finalBal: number, finalWithdrawal: number) => void;
  onUpdateSendBalance: (finalBal: number) => void;
  onRefreshProfile: () => Promise<void>;
  onFetchNotifications: () => Promise<void>;
}

/** Portals wallet withdrawal, P2P transfer, and receipt success modals into document.body. */
export default function DashboardModalsPortal({
  mounted,
  user,
  email,
  walletUnlockToken,
  showWithdrawModal,
  showSendMoneyModal,
  transferSuccessData,
  formatCurrency,
  onCloseWithdraw,
  onCloseSendMoney,
  onWithdrawUnlockExpired,
  onSendUnlockExpired,
  onCloseTransferSuccess,
  onTransferSuccess,
  onUpdateWithdrawBalance,
  onUpdateSendBalance,
  onRefreshProfile,
  onFetchNotifications,
}: DashboardModalsPortalProps) {
  if (!mounted || typeof document === "undefined") return null;

  return createPortal(
    <div className="notranslate" translate="no" lang="en" dir="ltr">
      <WithdrawalModal
        isOpen={showWithdrawModal}
        onClose={onCloseWithdraw}
        user={user}
        walletUnlockToken={walletUnlockToken}
        onUnlockExpired={onWithdrawUnlockExpired}
        formatCurrency={formatCurrency}
        onSuccess={onTransferSuccess}
        onUpdateBalance={onUpdateWithdrawBalance}
        onRefreshProfile={onRefreshProfile}
        onFetchNotifications={onFetchNotifications}
      />

      <SendMoneyModal
        isOpen={showSendMoneyModal}
        onClose={onCloseSendMoney}
        user={user}
        walletUnlockToken={walletUnlockToken}
        onUnlockExpired={onSendUnlockExpired}
        currentUserEmail={email}
        formatCurrency={formatCurrency}
        onSuccess={onTransferSuccess}
        onUpdateBalance={onUpdateSendBalance}
        onRefreshProfile={onRefreshProfile}
        onFetchNotifications={onFetchNotifications}
      />

      <TransferSuccessModal
        data={transferSuccessData}
        onClose={onCloseTransferSuccess}
        formatCurrency={formatCurrency}
      />
    </div>,
    document.body
  );
}

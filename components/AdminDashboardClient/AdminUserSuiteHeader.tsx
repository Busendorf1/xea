"use client";

import React from "react";
import { XCircle, User, Wallet, Shield, Users } from "lucide-react";
import styles from "./adminStyles";
import suiteStyles from "./AdminUserSuiteExtras.module.css";
import RoleStarBadges from "@/components/ui/RoleStarBadges";
import Button from "@/components/ui/Button";

export interface AdminUserSuiteHeaderProps {
  activeUser: any;
  isMonetized: boolean;
  isSuspended: boolean;
  isDeactivated: boolean;
  isAgent: boolean;
  isAgentBanned: boolean;
  userActionSubmitting: boolean;
  activeActionId?: string | null;
  activeTab: "profile" | "statement" | "network" | "security";
  setActiveTab: (tab: "profile" | "statement" | "network" | "security") => void;
  statementCount: number;
  networkCount: number;
  onClose: () => void;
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
}

export function AdminUserSuiteHeader({
  activeUser,
  isMonetized,
  isSuspended,
  isDeactivated,
  isAgent,
  isAgentBanned,
  userActionSubmitting,
  activeActionId,
  activeTab,
  setActiveTab,
  statementCount,
  networkCount,
  onClose,
  handleToggleAgent,
  handleBanAgent,
}: AdminUserSuiteHeaderProps) {
  return (
    <>
      <div className={styles.modalHeader}>
        <div className={styles.adminCls_160}>
          <div className={`${styles.adminCls_161} ${suiteStyles.avatarOverflowHidden}`}>
            {activeUser.profileImage ? (
              <img
                src={activeUser.profileImage}
                alt={activeUser.username || "User avatar"}
                className={suiteStyles.avatarImage}
              />
            ) : activeUser.firstName ? (
              activeUser.firstName.slice(0, 2).toUpperCase()
            ) : (
              "US"
            )}
          </div>
          <div>
            <h3 className={`${styles.modalTitle} ${styles.mZero}`}>
              {activeUser.business_name ||
                `${activeUser.firstName || ""} ${activeUser.lastName || ""}`.trim() ||
                activeUser.username}
            </h3>
            <div
              className={`${styles.adminCls_162} ${suiteStyles.headerMetaFlex}`}
            >
              <span>
                @{activeUser.username?.replace(/^@/, "")} &bull; {activeUser.email}
              </span>
              <RoleStarBadges
                email={activeUser.email}
                isCareer={activeUser.is_career}
                isAffiliate={activeUser.is_affiliate}
                affiliateRole={activeUser.affiliate_role}
                variant="profile"
              />
            </div>
            <div
              className={`${styles.suiteBadgesRow} ${suiteStyles.headerBadgesFlex}`}
            >
              {isMonetized ? (
                <span className={styles.suiteBadgeMonetized}>Monetized</span>
              ) : (
                <span className={styles.suiteBadgeNeutral}>Not Monetized</span>
              )}
              {isAgentBanned ? (
                <span
                  className={`${styles.suiteBadgeDanger} ${suiteStyles.clickableBadge}`}
                  onClick={() => setActiveTab("network")}
                  title={`Agency Privileges Banned: ${activeUser.agent_ban_reason || ""}`}
                >
                  Agent Banned
                </span>
              ) : isAgent ? (
                <span className={styles.suiteBadgeAgent}>Agent</span>
              ) : (
                <span className={styles.suiteBadgeNeutral}>Standard User</span>
              )}
              {isDeactivated ? (
                <span className={styles.suiteBadgeDanger}>Deactivated</span>
              ) : isSuspended ? (
                <span className={styles.suiteBadgeDanger}>Suspended</span>
              ) : (
                <span className={styles.suiteBadgeMonetized}>Active</span>
              )}

              <div className={suiteStyles.headerAgentActions}>
                {isAgentBanned ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={activeActionId === `ban-agent-${activeUser.id}`}
                    disabled={userActionSubmitting}
                    onClick={() =>
                      handleBanAgent &&
                      handleBanAgent(activeUser, {
                        banType: "unban",
                        reason: "Administrative reinstatement",
                      })
                    }
                    title="Lift agency ban"
                  >
                    Lift Ban
                  </Button>
                ) : isAgent ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    loading={activeActionId === `toggle-agent-${activeUser.id}`}
                    disabled={userActionSubmitting}
                    onClick={() => handleToggleAgent && handleToggleAgent(activeUser, false)}
                    title="Revoke agent status (revert to standard user)"
                  >
                    Revoke Agent
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={activeActionId === `toggle-agent-${activeUser.id}`}
                    disabled={userActionSubmitting}
                    onClick={() => handleToggleAgent && handleToggleAgent(activeUser, true)}
                    title="Make this user an official platform Agent"
                  >
                    + Make Agent
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
        <button onClick={onClose} className={styles.btnClose}>
          <XCircle size={22} />
        </button>
      </div>

      <div className={styles.userSuiteTabs}>
        <button
          onClick={() => setActiveTab("profile")}
          className={`${styles.userSuiteTab} ${activeTab === "profile" ? styles.userSuiteTabActive : ""}`}
        >
          <User size={16} />
          Profile &amp; Details
        </button>
        <button
          onClick={() => setActiveTab("statement")}
          className={`${styles.userSuiteTab} ${activeTab === "statement" ? styles.userSuiteTabActive : ""}`}
        >
          <Wallet size={16} />
          Wallet &amp; Statement ({statementCount})
        </button>
        <button
          onClick={() => setActiveTab("network")}
          className={`${styles.userSuiteTab} ${activeTab === "network" ? styles.userSuiteTabActive : ""}`}
        >
          <Users size={16} />
          Agent &amp; Followers ({networkCount})
        </button>
        <button
          onClick={() => setActiveTab("security")}
          className={`${styles.userSuiteTab} ${activeTab === "security" ? styles.userSuiteTabActive : ""}`}
        >
          <Shield size={16} />
          Security &amp; Ban Controls
        </button>
      </div>
    </>
  );
}

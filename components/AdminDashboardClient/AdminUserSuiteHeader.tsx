"use client";

import React from "react";
import { XCircle, User, Wallet, Shield, Users } from "lucide-react";
import styles from "./page.module.css";
import RoleStarBadges from "@/components/ui/RoleStarBadges";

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
          <div className={styles.adminCls_161} style={{ overflow: "hidden" }}>
            {activeUser.profileImage ? (
              <img
                src={activeUser.profileImage}
                alt={activeUser.username || "User avatar"}
                style={{ width: "100%", height: "100%", objectFit: "cover" }}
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
              className={styles.adminCls_162}
              style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}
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
              className={styles.suiteBadgesRow}
              style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}
            >
              {isMonetized ? (
                <span className={styles.suiteBadgeMonetized}>Monetized</span>
              ) : (
                <span className={styles.suiteBadgeNeutral}>Not Monetized</span>
              )}
              {isAgentBanned ? (
                <span
                  className={styles.suiteBadgeDanger}
                  style={{ cursor: "pointer" }}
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

              <div style={{ marginLeft: "auto", display: "inline-flex", gap: "4px" }}>
                {isAgentBanned ? (
                  <button
                    type="button"
                    disabled={userActionSubmitting}
                    onClick={() =>
                      handleBanAgent &&
                      handleBanAgent(activeUser, {
                        banType: "unban",
                        reason: "Administrative reinstatement",
                      })
                    }
                    className={`${styles.btnAction} ${styles.btnSuccess}`}
                    style={{ padding: "2px 8px", fontSize: "0.72rem" }}
                    title="Lift agency ban"
                  >
                    {activeActionId === `ban-agent-${activeUser.id}` && (
                      <span className={styles.btnSpinner} />
                    )}
                    {activeActionId === `ban-agent-${activeUser.id}` ? "Lifting..." : "Lift Ban"}
                  </button>
                ) : isAgent ? (
                  <button
                    type="button"
                    disabled={userActionSubmitting}
                    onClick={() => handleToggleAgent && handleToggleAgent(activeUser, false)}
                    className={`${styles.btnAction} ${styles.btnWarning}`}
                    style={{ padding: "2px 8px", fontSize: "0.72rem" }}
                    title="Revoke agent status (revert to standard user)"
                  >
                    {activeActionId === `toggle-agent-${activeUser.id}` && (
                      <span className={styles.btnSpinner} />
                    )}
                    {activeActionId === `toggle-agent-${activeUser.id}` ? "Revoking..." : "Revoke Agent"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={userActionSubmitting}
                    onClick={() => handleToggleAgent && handleToggleAgent(activeUser, true)}
                    className={`${styles.btnAction} ${styles.btnSuccess}`}
                    style={{ padding: "2px 8px", fontSize: "0.72rem" }}
                    title="Make this user an official platform Agent"
                  >
                    {activeActionId === `toggle-agent-${activeUser.id}` && (
                      <span className={styles.btnSpinner} />
                    )}
                    {activeActionId === `toggle-agent-${activeUser.id}` ? "Activating..." : "+ Make Agent"}
                  </button>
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

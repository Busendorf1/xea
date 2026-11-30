"use client";

import React from "react";
import { Users, User } from "lucide-react";
import styles from "./page.module.css";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import RoleStarBadges from "@/components/ui/RoleStarBadges";

const formatCurrency = (amount: number | string, country?: string | null) =>
  globalFormatCurrency(amount, country);

export interface AdminAgentsDirectoryTableProps {
  agents: any[];
  agentsLoading: boolean;
  agentsSearch: string;
  setAgentsSearch: (s: string) => void;
  setSelectedUser: (u: any) => void;
  handleSwitchToAgentFollowers: (agentEmail: string) => void;
  handleToggleAgent?: (user: any, makeAgent: boolean) => Promise<void> | void;
  handleRemoveAllFollowers?: (user: any) => Promise<void> | void;
  fetchAgentsList: (query?: string, fresh?: boolean) => Promise<void>;
  userActionSubmitting?: boolean;
  activeActionId?: string | null;
}

export function AdminAgentsDirectoryTable({
  agents,
  agentsLoading,
  agentsSearch,
  setAgentsSearch,
  setSelectedUser,
  handleSwitchToAgentFollowers,
  handleToggleAgent,
  handleRemoveAllFollowers,
  fetchAgentsList,
  userActionSubmitting,
  activeActionId,
}: AdminAgentsDirectoryTableProps) {
  return (
    <>
      <div className={styles.searchBar}>
        <input
          type="text"
          placeholder="Search agents by username, email, or referral code..."
          value={agentsSearch}
          onChange={(e) => setAgentsSearch(e.target.value)}
          className={styles.inputSearch}
        />
      </div>

      {agentsLoading ? (
        <div className={styles.loadingText}>Loading agents directory...</div>
      ) : agents.length === 0 ? (
        <div className={styles.emptyText}>No registered agents found matching your query.</div>
      ) : (
        <div className={styles.tableContainer}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th className={styles.th}>Agent Details</th>
                <th className={styles.th}>Referral Code</th>
                <th className={styles.th}>Followers / Downline</th>
                <th className={styles.th}>Commissions Earned</th>
                <th className={styles.th}>Agency Status</th>
                <th className={styles.th}>Disciplinary Actions</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((agent) => (
                <tr
                  key={agent.id}
                  className={`${styles.tr} ${styles.clickableRow}`}
                  onClick={() => setSelectedUser({ ...agent, initialTab: "network" })}
                  title="Click row to open agent operations suite and downline table"
                >
                  <td className={styles.td}>
                    <div className={styles.fw700}>
                      {agent.firstName || ""} {agent.lastName || ""}
                    </div>
                    <div className={styles.adminCls_43}>
                      @{agent.username?.replace(/^@/, "") || "user"}
                      <RoleStarBadges
                        email={agent.email}
                        isCareer={agent.is_career}
                        isAffiliate={agent.is_affiliate}
                        affiliateRole={agent.affiliate_role}
                        variant="compact"
                      />
                    </div>
                    <div className={styles.adminCls_44}>{agent.email}</div>
                  </td>
                  <td className={styles.td}>
                    {agent.referral_code ? (
                      <span className={`${styles.userBadge} ${styles.activeAgentBadge}`}>
                        {agent.referral_code}
                      </span>
                    ) : (
                      <span className={styles.adminCls_45}>None generated</span>
                    )}
                  </td>
                  <td className={styles.td}>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSwitchToAgentFollowers(agent.email);
                      }}
                      className={`${styles.btnAction} ${styles.adminCls_51} ${styles.btnCompact}`}
                      title="View all followers referred by this agent"
                    >
                      <Users size={12} className={styles.iconSmallSpacing} />
                      {agent.followers_count || 0} Follower{agent.followers_count === 1 ? "" : "s"}
                    </button>
                  </td>
                  <td className={styles.td}>
                    <div className={styles.fw800}>{formatCurrency(agent.total_earned || 0)}</div>
                  </td>
                  <td className={styles.td}>
                    {agent.is_agent_banned ? (
                      <div>
                        <span className={`${styles.userBadge} ${styles.adminCls_48}`}>
                          AGENCY BANNED
                        </span>
                        {agent.agent_ban_reason && (
                          <div className={styles.adminCls_47}>Reason: {agent.agent_ban_reason}</div>
                        )}
                      </div>
                    ) : agent.is_agent ? (
                      <span className={`${styles.userBadge} ${styles.monetizedYes}`}>
                        OFFICIAL AGENT
                      </span>
                    ) : (
                      <span className={styles.userBadge}>REVOKED / STANDARD</span>
                    )}
                  </td>
                  <td className={styles.td}>
                    <div className={styles.actionsCell} onClick={(e) => e.stopPropagation()}>
                      {agent.is_agent ? (
                        <button
                          disabled={userActionSubmitting}
                          onClick={async (e) => {
                            e.stopPropagation();
                            if (handleToggleAgent) {
                              await handleToggleAgent(agent, false);
                              await fetchAgentsList(agentsSearch, true);
                            }
                          }}
                          className={`${styles.btnAction} ${styles.btnWarning}`}
                          title="Revoke official agent privileges"
                        >
                          {activeActionId === `toggle-agent-${agent.id}` && (
                            <span className={styles.btnSpinner} />
                          )}
                          {activeActionId === `toggle-agent-${agent.id}` ? "Revoking..." : "Revoke Agent"}
                        </button>
                      ) : !agent.is_agent_banned ? (
                        <button
                          disabled={userActionSubmitting}
                          onClick={async (e) => {
                            e.stopPropagation();
                            if (handleToggleAgent) {
                              await handleToggleAgent(agent, true);
                              await fetchAgentsList(agentsSearch, true);
                            }
                          }}
                          className={`${styles.btnAction} ${styles.btnSuccess}`}
                          title="Make this user an official Agent"
                        >
                          {activeActionId === `toggle-agent-${agent.id}` && (
                            <span className={styles.btnSpinner} />
                          )}
                          {activeActionId === `toggle-agent-${agent.id}` ? "Activating..." : "+ Make Agent"}
                        </button>
                      ) : null}

                      {agent.followers_count > 0 && (
                        <button
                          disabled={userActionSubmitting}
                          onClick={async (e) => {
                            e.stopPropagation();
                            if (handleRemoveAllFollowers) {
                              await handleRemoveAllFollowers(agent);
                              await fetchAgentsList(agentsSearch, true);
                            }
                          }}
                          className={`${styles.btnAction} ${styles.btnDanger}`}
                          title="Purge / detach all followers from this agent"
                        >
                          {activeActionId === `purge-followers-${agent.id}` && (
                            <span className={styles.btnSpinner} />
                          )}
                          {activeActionId === `purge-followers-${agent.id}`
                            ? "Purging..."
                            : `Purge Followers (${agent.followers_count})`}
                        </button>
                      )}

                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedUser({ ...agent, initialTab: "network" });
                        }}
                        className={styles.btnAction}
                        title="Open full agent operations suite & network breakdown"
                      >
                        <User size={13} className={styles.iconSmallSpacing} />
                        Manage
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

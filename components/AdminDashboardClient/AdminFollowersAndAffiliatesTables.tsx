"use client";

import React from "react";
import { User } from "lucide-react";
import styles from "./adminStyles";
import miscStyles from "./AdminMiscExtras.module.css";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import RoleStarBadges from "@/components/ui/RoleStarBadges";

const formatCurrency = (amount: number | string, country?: string | null) =>
  globalFormatCurrency(amount, country);

export interface AdminFollowersRegistryViewProps {
  followers: any[];
  followersLoading: boolean;
  followersSearch: string;
  setFollowersSearch: (s: string) => void;
  followersAgentFilter: string;
  setFollowersAgentFilter: (s: string) => void;
  followersCount: number;
  followersPage: number;
  setFollowersPage: (p: number) => void;
  setSelectedUser: (u: any) => void;
  handleRemoveFollower?: (user: any, refereeEmail: string, followerLabel?: string) => Promise<void> | void;
  fetchFollowersList: (page?: number, query?: string, agentEmail?: string) => Promise<void>;
  userActionSubmitting?: boolean;
  activeActionId?: string | null;
  renderPagination?: (
    currentPage: number,
    setCurrentPage: (p: number) => void,
    totalCount: number,
    limit?: number,
    setLimit?: (l: number) => void
  ) => React.ReactNode;
}

export function AdminFollowersRegistryView({
  followers,
  followersLoading,
  followersSearch,
  setFollowersSearch,
  followersAgentFilter,
  setFollowersAgentFilter,
  followersCount,
  followersPage,
  setFollowersPage,
  setSelectedUser,
  handleRemoveFollower,
  fetchFollowersList,
  userActionSubmitting,
  activeActionId,
  renderPagination,
}: AdminFollowersRegistryViewProps) {
  return (
    <>
      {followersAgentFilter && (
        <div className={styles.agentFilterBanner}>
          <div className={styles.agentFilterBannerText}>
            Showing followers connected to agent: <strong>{followersAgentFilter}</strong>
          </div>
          <button
            type="button"
            onClick={() => setFollowersAgentFilter("")}
            className={`${styles.btnAction} ${styles.btnCompactSm}`}
          >
            Clear Filter (Show All)
          </button>
        </div>
      )}

      <div className={styles.searchBar}>
        <input
          type="text"
          placeholder="Search by follower email/username or agent email/username..."
          value={followersSearch}
          onChange={(e) => {
            setFollowersSearch(e.target.value);
            setFollowersPage(0);
          }}
          className={styles.inputSearch}
        />
      </div>

      {followersLoading ? (
        <div className={styles.loadingText}>Loading followers registry...</div>
      ) : followers.length === 0 ? (
        <div className={styles.emptyText}>No registered follower edges found matching your search.</div>
      ) : (
        <div className={styles.tableContainer}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th className={styles.th}>Follower (Invitee)</th>
                <th className={styles.th}>Upline Agent</th>
                <th className={styles.th}>Deduction Rate</th>
                <th className={styles.th}>Commissions Generated</th>
                <th className={styles.th}>Connected Date</th>
                <th className={styles.th}>Status</th>
                <th className={styles.th}>Complaint Actions</th>
              </tr>
            </thead>
            <tbody>
              {followers.map((row) => (
                <tr key={row.id} className={styles.tr}>
                  <td className={styles.td}>
                    <div className={styles.fw700}>
                      {row.follower_name || `@${row.follower_username}`}
                    </div>
                    <div className={styles.adminCls_43}>@{row.follower_username}</div>
                    <div className={styles.adminCls_44}>{row.follower_email}</div>
                  </td>
                  <td className={styles.td}>
                    <div className={styles.fw700}>
                      {row.agent_name || `@${row.agent_username}`}
                    </div>
                    <div className={styles.adminCls_43}>
                      @{row.agent_username} {row.agent_code ? `(${row.agent_code})` : ""}
                    </div>
                    <div className={styles.adminCls_44}>{row.agent_email}</div>
                  </td>
                  <td className={styles.td}>
                    <span className={`${styles.userBadge} ${styles.commissionRateBadge}`}>
                      {Math.round(row.commission_rate * 100)}%
                    </span>
                  </td>
                  <td className={styles.td}>
                    <div className={styles.fw800}>
                      {formatCurrency(row.total_commission_earned || 0)}
                    </div>
                  </td>
                  <td className={styles.td}>
                    <div className={styles.adminCls_44}>
                      {row.created_at ? new Date(row.created_at).toLocaleDateString() : "N/A"}
                    </div>
                  </td>
                  <td className={styles.td}>
                    <span
                      className={`${styles.userBadge} ${
                        row.status === "opted_out" ? styles.adminCls_48 : styles.monetizedYes
                      }`}
                    >
                      {row.status === "opted_out" ? "Opted Out" : "Active Follower"}
                    </span>
                  </td>
                  <td className={styles.td}>
                    <div className={styles.actionsCell}>
                      <button
                        disabled={userActionSubmitting}
                        onClick={async () => {
                          if (handleRemoveFollower) {
                            await handleRemoveFollower(
                              {
                                id: row.agent_id,
                                email: row.agent_email,
                                username: row.agent_username,
                              },
                              row.follower_email,
                              `@${row.follower_username} (${row.follower_email})`
                            );
                            await fetchFollowersList(followersPage, followersSearch, followersAgentFilter);
                          }
                        }}
                        className={`${styles.btnAction} ${styles.btnDanger}`}
                        title="Detach and remove this follower from the agent"
                      >
                        {activeActionId === `remove-follower-${row.follower_email}` && (
                          <span className={styles.btnSpinner} />
                        )}
                        {activeActionId === `remove-follower-${row.follower_email}`
                          ? "Removing..."
                          : "Remove Follower"}
                      </button>

                      {row.follower_id && (
                        <button
                          onClick={() =>
                            setSelectedUser({
                              id: row.follower_id,
                              email: row.follower_email,
                              username: row.follower_username,
                            })
                          }
                          className={styles.btnAction}
                          title="Inspect follower account profile"
                        >
                          Inspect User
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {renderPagination &&
        followersCount > 50 &&
        renderPagination(followersPage, setFollowersPage, followersCount, 50)}
    </>
  );
}

export interface AdminAffiliatesRegistryViewProps {
  affiliates: any[];
  affiliatesLoading: boolean;
  affiliatesSearch: string;
  setAffiliatesSearch: (s: string) => void;
  affiliatesCount: number;
  affiliatesPage: number;
  setAffiliatesPage: (p: number) => void;
  setSelectedUser: (u: any) => void;
  handleUpdateSpecialRoles?: (
    user: any,
    roles: { isCareer: boolean; isAffiliate: boolean; affiliateRole?: string | null }
  ) => Promise<void> | void;
  fetchAffiliatesList: (page?: number, query?: string, fresh?: boolean) => Promise<void>;
  userActionSubmitting?: boolean;
  activeActionId?: string | null;
  renderPagination?: (
    currentPage: number,
    setCurrentPage: (p: number) => void,
    totalCount: number,
    limit?: number,
    setLimit?: (l: number) => void
  ) => React.ReactNode;
}

export function AdminAffiliatesRegistryView({
  affiliates,
  affiliatesLoading,
  affiliatesSearch,
  setAffiliatesSearch,
  affiliatesCount,
  affiliatesPage,
  setAffiliatesPage,
  setSelectedUser,
  handleUpdateSpecialRoles,
  fetchAffiliatesList,
  userActionSubmitting,
  activeActionId,
  renderPagination,
}: AdminAffiliatesRegistryViewProps) {
  return (
    <>
      <div className={styles.searchBar}>
        <input
          type="text"
          placeholder="Search affiliates by username, email, referral code, or role title..."
          value={affiliatesSearch}
          onChange={(e) => {
            setAffiliatesSearch(e.target.value);
            setAffiliatesPage(0);
          }}
          className={styles.inputSearch}
        />
      </div>

      {affiliatesLoading ? (
        <div className={styles.loadingText}>Loading affiliates directory...</div>
      ) : affiliates.length === 0 ? (
        <div className={styles.emptyText}>No registered affiliates found matching your query.</div>
      ) : (
        <div className={styles.tableContainer}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th className={styles.th}>Affiliate Details</th>
                <th className={styles.th}>Role &amp; Badge</th>
                <th className={styles.th}>Career Staff</th>
                <th className={styles.th}>50% Yield Earnings</th>
                <th className={styles.th}>Wallet Balance</th>
                <th className={styles.th}>Joined Date</th>
                <th className={styles.th}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {affiliates.map((aff) => (
                <tr
                  key={aff.id}
                  className={`${styles.tr} ${styles.clickableRow}`}
                  onClick={() => setSelectedUser(aff)}
                  title="Click to view affiliate profile & wallet"
                >
                  <td className={styles.td}>
                    <div className={styles.fw700}>
                      {aff.firstName} {aff.lastName}
                    </div>
                    <div className={styles.adminCls_43}>
                      @{aff.username?.replace(/^@/, "") || "user"}
                      <RoleStarBadges
                        email={aff.email}
                        isCareer={aff.is_career}
                        isAffiliate={aff.is_affiliate}
                        affiliateRole={aff.affiliate_role}
                        variant="compact"
                      />
                    </div>
                    <div className={styles.adminCls_44}>{aff.email}</div>
                  </td>
                  <td className={styles.td}>
                    <span className={`${styles.userBadge} ${styles.affiliateTableBadge}`}>
                      {aff.affiliate_role || "Official Affiliate"}
                    </span>
                  </td>
                  <td className={styles.td}>
                    {aff.is_career ? (
                      <span className={`${styles.userBadge} ${styles.careerTableBadge}`}>
                        PAAYH TEAM
                      </span>
                    ) : (
                      <span className={styles.userBadge}>External Partner</span>
                    )}
                  </td>
                  <td className={styles.td}>
                    <div className={`${styles.fw800} ${miscStyles.affiliateYieldPrimary}`}>
                      {formatCurrency(aff.affiliate_earned_total || 0)}
                    </div>
                  </td>
                  <td className={styles.td}>
                    <div className={styles.fw800}>{formatCurrency(aff.balance || 0)}</div>
                  </td>
                  <td className={styles.td}>
                    <div className={styles.adminCls_44}>
                      {aff.created_at ? new Date(aff.created_at).toLocaleDateString() : "N/A"}
                    </div>
                  </td>
                  <td className={styles.td}>
                    <div className={styles.actionsCell} onClick={(e) => e.stopPropagation()}>
                      <button
                        disabled={userActionSubmitting}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedUser({ ...aff, initialTab: "profile" });
                        }}
                        className={styles.btnAction}
                        title="Open affiliate profile, edit details & special roles"
                      >
                        <User size={13} className={styles.iconSmallSpacing} />
                        Manage
                      </button>

                      <button
                        disabled={userActionSubmitting}
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (handleUpdateSpecialRoles) {
                            await handleUpdateSpecialRoles(aff, {
                              isCareer: Boolean(aff.is_career),
                              isAffiliate: false,
                              affiliateRole: null,
                            });
                            await fetchAffiliatesList(affiliatesPage, affiliatesSearch, true);
                          }
                        }}
                        className={`${styles.btnAction} ${styles.btnDanger}`}
                        title="Revoke affiliate badge and partnership privileges"
                      >
                        {activeActionId === `special-roles-${aff.id}` && (
                          <span className={styles.btnSpinner} />
                        )}
                        {activeActionId === `special-roles-${aff.id}`
                          ? "Updating..."
                          : "Revoke Affiliate"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {renderPagination &&
        affiliatesCount > 50 &&
        renderPagination(affiliatesPage, setAffiliatesPage, affiliatesCount, 50)}
    </>
  );
}

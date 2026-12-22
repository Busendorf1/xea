"use client";

import React from "react";
import { Users, Network, RefreshCw, Sparkles } from "lucide-react";
import styles from "./adminStyles";
import { AdminAgentsDirectoryTable } from "./AdminAgentsDirectoryTable";
import {
  AdminFollowersRegistryView,
  AdminAffiliatesRegistryView,
} from "./AdminFollowersAndAffiliatesTables";

export interface AdminAgentsNetworkTabProps {
  setSelectedUser: (u: any) => void;
  handleToggleAgent?: (user: any, makeAgent: boolean) => Promise<void> | void;
  handleBanAgent?: (user: any, options: any) => Promise<void> | void;
  handleRemoveFollower?: (user: any, refereeEmail: string, followerLabel?: string) => Promise<void> | void;
  handleRemoveAllFollowers?: (user: any) => Promise<void> | void;
  handleUpdateSpecialRoles?: (
    user: any,
    roles: { isCareer: boolean; isAffiliate: boolean; affiliateRole?: string | null }
  ) => Promise<void> | void;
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

export const AdminAgentsNetworkTab = React.memo(function AdminAgentsNetworkTab({
  setSelectedUser,
  handleToggleAgent,
  handleRemoveFollower,
  handleRemoveAllFollowers,
  handleUpdateSpecialRoles,
  userActionSubmitting,
  activeActionId,
  renderPagination,
}: AdminAgentsNetworkTabProps) {
  const [activeSubTab, setActiveSubTab] = React.useState<"agents" | "followers" | "affiliates">("agents");

  const [agents, setAgents] = React.useState<any[]>([]);
  const [agentsLoading, setAgentsLoading] = React.useState(false);
  const [agentsSearch, setAgentsSearch] = React.useState("");

  const [followers, setFollowers] = React.useState<any[]>([]);
  const [followersLoading, setFollowersLoading] = React.useState(false);
  const [followersSearch, setFollowersSearch] = React.useState("");
  const [followersAgentFilter, setFollowersAgentFilter] = React.useState<string>("");
  const [followersCount, setFollowersCount] = React.useState(0);
  const [followersPage, setFollowersPage] = React.useState(0);

  const [affiliates, setAffiliates] = React.useState<any[]>([]);
  const [affiliatesLoading, setAffiliatesLoading] = React.useState(false);
  const [affiliatesSearch, setAffiliatesSearch] = React.useState("");
  const [affiliatesCount, setAffiliatesCount] = React.useState(0);
  const [affiliatesPage, setAffiliatesPage] = React.useState(0);

  const agentsSeqRef = React.useRef(0);
  const agentsAbortRef = React.useRef<AbortController | null>(null);
  const agentsLoadedRef = React.useRef(false);
  const followersSeqRef = React.useRef(0);
  const followersAbortRef = React.useRef<AbortController | null>(null);
  const followersLoadedRef = React.useRef(false);
  const affiliatesSeqRef = React.useRef(0);
  const affiliatesAbortRef = React.useRef<AbortController | null>(null);
  const affiliatesLoadedRef = React.useRef(false);

  React.useEffect(() => {
    return () => {
      agentsAbortRef.current?.abort();
      followersAbortRef.current?.abort();
      affiliatesAbortRef.current?.abort();
    };
  }, []);

  const fetchAgentsList = React.useCallback(async (query = "", fresh = false) => {
    agentsAbortRef.current?.abort();
    const controller = new AbortController();
    agentsAbortRef.current = controller;
    const seq = ++agentsSeqRef.current;

    if (!agentsLoadedRef.current) setAgentsLoading(true);
    try {
      const res = await fetch(
        `/api/admin/users?type=agents_list&search=${encodeURIComponent(query)}${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      const data = await res.json();
      if (seq !== agentsSeqRef.current) return;
      if (data?.agents) {
        setAgents(data.agents);
        agentsLoadedRef.current = true;
      }
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== agentsSeqRef.current) return;
      console.error("Error fetching agents list:", e);
    } finally {
      if (seq === agentsSeqRef.current) setAgentsLoading(false);
    }
  }, []);

  const fetchFollowersList = React.useCallback(async (page = 0, query = "", agentEmail = "") => {
    followersAbortRef.current?.abort();
    const controller = new AbortController();
    followersAbortRef.current = controller;
    const seq = ++followersSeqRef.current;

    if (!followersLoadedRef.current) setFollowersLoading(true);
    try {
      const res = await fetch(
        `/api/admin/users?type=followers_list&page=${page}&limit=50&search=${encodeURIComponent(query)}&agentEmail=${encodeURIComponent(agentEmail)}`,
        { cache: "no-store", signal: controller.signal }
      );
      const data = await res.json();
      if (seq !== followersSeqRef.current) return;
      if (data?.followers) {
        setFollowers(data.followers);
        setFollowersCount(data.count || 0);
        followersLoadedRef.current = true;
      }
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== followersSeqRef.current) return;
      console.error("Error fetching followers list:", e);
    } finally {
      if (seq === followersSeqRef.current) setFollowersLoading(false);
    }
  }, []);

  const fetchAffiliatesList = React.useCallback(async (page = 0, query = "", fresh = false) => {
    affiliatesAbortRef.current?.abort();
    const controller = new AbortController();
    affiliatesAbortRef.current = controller;
    const seq = ++affiliatesSeqRef.current;

    if (!affiliatesLoadedRef.current) setAffiliatesLoading(true);
    try {
      const res = await fetch(
        `/api/admin/users?type=affiliates_list&page=${page}&limit=50&search=${encodeURIComponent(query)}${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      const data = await res.json();
      if (seq !== affiliatesSeqRef.current) return;
      if (data?.affiliates) {
        setAffiliates(data.affiliates);
        setAffiliatesCount(data.count || 0);
        affiliatesLoadedRef.current = true;
      }
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== affiliatesSeqRef.current) return;
      console.error("Error fetching affiliates list:", e);
    } finally {
      if (seq === affiliatesSeqRef.current) setAffiliatesLoading(false);
    }
  }, []);

  React.useEffect(() => {
    const timer = setTimeout(() => {
      fetchAgentsList(agentsSearch);
    }, agentsSearch ? 250 : 0);
    return () => clearTimeout(timer);
  }, [fetchAgentsList, agentsSearch]);

  React.useEffect(() => {
    const timer = setTimeout(() => {
      fetchFollowersList(followersPage, followersSearch, followersAgentFilter);
    }, followersSearch ? 250 : 0);
    return () => clearTimeout(timer);
  }, [fetchFollowersList, followersPage, followersSearch, followersAgentFilter]);

  React.useEffect(() => {
    const timer = setTimeout(() => {
      fetchAffiliatesList(affiliatesPage, affiliatesSearch);
    }, affiliatesSearch ? 250 : 0);
    return () => clearTimeout(timer);
  }, [fetchAffiliatesList, affiliatesPage, affiliatesSearch]);

  React.useEffect(() => {
    const onAdminRefresh = (e: Event) => {
      if ((e as CustomEvent<{ tab?: string }>).detail?.tab === "agents-network") {
        void fetchAgentsList(agentsSearch, true);
        void fetchFollowersList(followersPage, followersSearch, followersAgentFilter);
        void fetchAffiliatesList(affiliatesPage, affiliatesSearch, true);
      }
    };
    window.addEventListener("paayh:admin-refresh", onAdminRefresh);
    return () => window.removeEventListener("paayh:admin-refresh", onAdminRefresh);
  }, [
    fetchAgentsList,
    fetchFollowersList,
    fetchAffiliatesList,
    agentsSearch,
    followersPage,
    followersSearch,
    followersAgentFilter,
    affiliatesPage,
    affiliatesSearch,
  ]);

  const handleSwitchToAgentFollowers = (agentEmail: string) => {
    setFollowersAgentFilter(agentEmail);
    setFollowersPage(0);
    setActiveSubTab("followers");
  };

  return (
    <>
      <div className={styles.agentHeaderFlex}>
        <div>
          <h1 className={styles.sectionTitle}>Agent &amp; Affiliate Network Directory</h1>
          <p className={styles.sectionSubtitle}>
            Live platform agents, downline invitees, official affiliates, commission payouts, and partnership controls.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            fetchAgentsList(agentsSearch, true);
            fetchFollowersList(followersPage, followersSearch, followersAgentFilter);
            fetchAffiliatesList(affiliatesPage, affiliatesSearch, true);
          }}
          disabled={agentsLoading || followersLoading || affiliatesLoading}
          className={`${styles.btnAction} ${styles.adminCls_40}`}
        >
          <RefreshCw size={14} className={agentsLoading || followersLoading || affiliatesLoading ? "spin" : ""} />
          <span>Refresh Network</span>
        </button>
      </div>

      <div className={styles.subTabNavRow}>
        <button
          type="button"
          onClick={() => setActiveSubTab("agents")}
          className={`${styles.btnAction} ${activeSubTab === "agents" ? styles.btnSuccess : ""} ${styles.subTabActionBtn}`}
        >
          <Users size={16} />
          <span>Agents Directory ({agents.length})</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveSubTab("followers")}
          className={`${styles.btnAction} ${activeSubTab === "followers" ? styles.btnSuccess : ""} ${styles.subTabActionBtn}`}
        >
          <Network size={16} />
          <span>Followers Registry ({followersCount})</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveSubTab("affiliates")}
          className={`${styles.btnAction} ${activeSubTab === "affiliates" ? styles.btnSuccess : ""} ${styles.subTabActionBtn}`}
        >
          <Sparkles size={16} />
          <span>Affiliates Registry ({affiliatesCount})</span>
        </button>
      </div>

      {activeSubTab === "agents" && (
        <AdminAgentsDirectoryTable
          agents={agents}
          agentsLoading={agentsLoading}
          agentsSearch={agentsSearch}
          setAgentsSearch={setAgentsSearch}
          setSelectedUser={setSelectedUser}
          handleSwitchToAgentFollowers={handleSwitchToAgentFollowers}
          handleToggleAgent={handleToggleAgent}
          handleRemoveAllFollowers={handleRemoveAllFollowers}
          fetchAgentsList={fetchAgentsList}
          userActionSubmitting={userActionSubmitting}
          activeActionId={activeActionId}
        />
      )}

      {activeSubTab === "followers" && (
        <AdminFollowersRegistryView
          followers={followers}
          followersLoading={followersLoading}
          followersSearch={followersSearch}
          setFollowersSearch={setFollowersSearch}
          followersAgentFilter={followersAgentFilter}
          setFollowersAgentFilter={setFollowersAgentFilter}
          followersCount={followersCount}
          followersPage={followersPage}
          setFollowersPage={setFollowersPage}
          setSelectedUser={setSelectedUser}
          handleRemoveFollower={handleRemoveFollower}
          fetchFollowersList={fetchFollowersList}
          userActionSubmitting={userActionSubmitting}
          activeActionId={activeActionId}
          renderPagination={renderPagination}
        />
      )}

      {activeSubTab === "affiliates" && (
        <AdminAffiliatesRegistryView
          affiliates={affiliates}
          affiliatesLoading={affiliatesLoading}
          affiliatesSearch={affiliatesSearch}
          setAffiliatesSearch={setAffiliatesSearch}
          affiliatesCount={affiliatesCount}
          affiliatesPage={affiliatesPage}
          setAffiliatesPage={setAffiliatesPage}
          setSelectedUser={setSelectedUser}
          handleUpdateSpecialRoles={handleUpdateSpecialRoles}
          fetchAffiliatesList={fetchAffiliatesList}
          userActionSubmitting={userActionSubmitting}
          activeActionId={activeActionId}
          renderPagination={renderPagination}
        />
      )}
    </>
  );
});

export default AdminAgentsNetworkTab;

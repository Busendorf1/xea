"use client";

import React from "react";
import dynamic from "next/dynamic";
import styles from "./adminStyles";
import ErrorBoundary from "@/components/ui/ErrorBoundary";
import { AdminDashboardModals } from "./AdminDashboardModals";
import { AdminAdCard, AdminHighlightCard } from "./AdminCampaignCards";
import { AdminAccountsTab, AdminHelpCenterTab, AdminReportedAdsTab } from "./AdminCoreTabs";
import {
  AdminHeader,
  AdminSidebar,
  AdminCampaignQueueOrActiveSection,
} from "./AdminLayoutAndCampaignTabs";
import { AdminPagination } from "./AdminPagination";
import { useAdminDashboardState } from "./useAdminDashboardState";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import type { ChartLaunchRequest } from "@/lib/admin/adminTimeseriesDefs";

const tabLoading = () => <div className={styles.loadingText}>Loading panel...</div>;

const AdminAgentsNetworkTab = dynamic(() => import("./AdminAgentsNetworkTab"), { ssr: false, loading: tabLoading });
const AdminPayoutsTab = dynamic(() => import("./AdminPayoutsTab"), { ssr: false, loading: tabLoading });
const AdminMasterStatementTab = dynamic(() => import("./AdminMasterStatementTab"), { ssr: false, loading: tabLoading });
const AdminReconciliationTab = dynamic(() => import("./AdminReconciliationTab"), { ssr: false, loading: tabLoading });
const AdminOverviewTab = dynamic(() => import("./AdminOverviewTab"), { ssr: false, loading: tabLoading });
const AdminDirectPostTab = dynamic(() => import("./AdminDirectPostTab"), { ssr: false, loading: tabLoading });
const AdminAdCreditsTab = dynamic(() => import("./AdminAdCreditsTab"), { ssr: false, loading: tabLoading });
const AdminSendNotificationsTab = dynamic(() => import("./AdminSendNotificationsTab"), { ssr: false, loading: tabLoading });
const AdminQueuesTab = dynamic(() => import("./AdminQueuesTab"), { ssr: false, loading: tabLoading });
const AdminCampaignInsightsTab = dynamic(() => import("./AdminCampaignInsightsTab"), { ssr: false, loading: tabLoading });
const AdminMarketIntelligenceTab = dynamic(() => import("./AdminMarketIntelligenceTab"), { ssr: false, loading: tabLoading });
const AdminTrafficTab = dynamic(() => import("./AdminTrafficTab"), { ssr: false, loading: tabLoading });
const AdminBookmarkMessagesTab = dynamic(() => import("./AdminBookmarkMessagesTab"), { ssr: false, loading: tabLoading });
const AdminRecoveryTab = dynamic(() => import("./AdminRecoveryTab"), { ssr: false, loading: tabLoading });
const AdminAdIntelligenceModal = dynamic(() => import("./AdminAdIntelligenceModal"), { ssr: false });
const AdminMetricChartModal = dynamic(() => import("./AdminMetricChartModal"), { ssr: false });
const DeliveryControlModal = dynamic(() => import("@/components/MyAds/DeliveryControlModal"), { ssr: false });

interface AdminDashboardClientProps {
  session: {
    user?: {
      email?: string | null;
      name?: string | null;
      image?: string | null;
      adminRole?: string;
    };
  };
  adminEmails: string[];
  adminRole?: string;
}

const formatCurrency = (amount: number | string, country?: string | null) =>
  globalFormatCurrency(amount, country);

export default function AdminDashboardClient({ session, adminRole }: AdminDashboardClientProps) {
  const effectiveAdminRole = adminRole ?? session.user?.adminRole;
  const s = useAdminDashboardState();
  const [activeChart, setActiveChart] = React.useState<ChartLaunchRequest | null>(null);

  const renderPagination = (
    currentPage: number,
    setCurrentPage: (p: number) => void,
    totalCount: number,
    limit: number = 10,
    setLimit?: (l: number) => void
  ) => (
    <AdminPagination
      currentPage={currentPage}
      setCurrentPage={setCurrentPage}
      totalCount={totalCount}
      limit={limit}
      setLimit={setLimit}
    />
  );

  const renderAdminAdCard = (ad: any, isQueue = false) => (
    <AdminAdCard
      key={ad.id}
      ad={ad}
      isQueue={isQueue}
      campaignActionLoading={s.campaignActionLoading}
      handleApproveAd={s.handleApproveAd}
      handleRejectAd={s.handleRejectAd}
      handleDeleteAd={s.handleDeleteAd}
      handleTogglePauseAd={s.handleTogglePauseAd}
      handleDeactivateAd={s.handleDeactivateAd}
      setEditAdData={s.setEditAdData}
      onInspectAdDetails={s.handleOpenMarketAdDetails}
      onOpenDeliveryControl={isQueue ? undefined : (a) => s.setDeliveryControlAd(a)}
      isSelected={!isQueue && s.selectedActiveAdIds.includes(String(ad.id))}
      onToggleSelect={isQueue ? undefined : s.toggleSelectActiveAd}
    />
  );

  const renderAdminHighlightCard = (highlight: any, isQueue = false) => (
    <AdminHighlightCard
      key={highlight.id}
      highlight={highlight}
      isQueue={isQueue}
      campaignActionLoading={s.campaignActionLoading}
      handleApproveHighlight={s.handleApproveHighlight}
      handleRejectHighlight={s.handleRejectHighlight}
      handleDeleteHighlight={s.handleDeleteHighlight}
      handleTogglePauseHighlight={s.handleTogglePauseHighlight}
      setEditHighlightData={s.setEditHighlightData}
    />
  );

  return (
    <div className={styles.adminWrapper}>
      <AdminHeader
        email={session.user?.email}
        theme={s.theme}
        setTheme={s.setTheme}
        mounted={s.mounted}
      />

      <div className={styles.dashboardContent}>
        <AdminSidebar
          activeTab={s.activeTab}
          handleTabChange={s.handleTabChange}
          stats={s.stats}
          helpTicketsCount={s.openHelpTicketsCount ?? s.stats.helpTicketsCount}
          reportedAdsCount={s.reportedAdsCount || s.stats.reportedCount}
          handleRefresh={s.handleRefresh}
          refreshing={s.refreshing}
          loading={s.loading}
        />

        {/* Main Content Area */}
        <main className={styles.mainPanel}>
          {s.activeTab === "overview" && (
            <ErrorBoundary label="Overview metrics">
              <AdminOverviewTab
                loading={s.loading && !s.overviewLoaded}
                stats={s.stats}
                showAdminBalance={s.showAdminBalance}
                toggleAdminBalance={s.toggleAdminBalance}
                formatCurrency={formatCurrency}
                onOpenMarketIntelligence={() => s.handleTabChange("market-intelligence")}
                onOpenChart={setActiveChart}
                onInspectUser={s.handleSelectUserByEmail}
                onOpenReconciliation={() => s.handleTabChange("reconciliation")}
              />
            </ErrorBoundary>
          )}

          {s.activeTab === "market-intelligence" && (
            <ErrorBoundary label="Market intelligence charts">
              <AdminMarketIntelligenceTab
                showAdminBalance={s.showAdminBalance}
                toggleAdminBalance={s.toggleAdminBalance}
                formatCurrency={formatCurrency}
                onInspectAd={s.handleOpenMarketAdDetails}
                onSelectUser={s.handleSelectUserByEmail}
                onOpenChart={setActiveChart}
              />
            </ErrorBoundary>
          )}

          {s.activeTab === "traffic-analytics" && (
            <ErrorBoundary label="Traffic and language analytics">
              <AdminTrafficTab />
            </ErrorBoundary>
          )}

          {s.activeTab === "accounts" && (
            <AdminAccountsTab
              loading={s.loading}
              users={s.users}
              usersPage={s.usersPage}
              setUsersPage={s.setUsersPage}
              usersCount={s.usersCount}
              usersLimit={s.usersLimit}
              setUsersLimit={s.setUsersLimit}
              searchQuery={s.searchQuery}
              setSearchQuery={s.setSearchQuery}
              renderPagination={renderPagination}
              setSelectedUser={s.setSelectedUser}
              handleToggleMonetization={s.handleToggleMonetization}
              handleToggleAgent={s.handleToggleAgent}
              userActionSubmitting={s.userActionSubmitting}
              activeActionId={s.activeActionId}
              usersFilter={s.usersFilter}
              setUsersFilter={s.setUsersFilter}
              setBanModalUser={s.setBanModalUser}
              setBanModalStatus={s.setBanModalStatus}
              setBanModalReason={s.setBanModalReason}
              onOpenChart={setActiveChart}
            />
          )}

          {s.activeTab === "agents-network" && (
            <AdminAgentsNetworkTab
              setSelectedUser={s.setSelectedUser}
              handleToggleAgent={s.handleToggleAgent}
              handleBanAgent={s.handleBanAgent}
              handleRemoveFollower={s.handleRemoveFollower}
              handleRemoveAllFollowers={s.handleRemoveAllFollowers}
              handleUpdateSpecialRoles={s.handleUpdateSpecialRoles}
              userActionSubmitting={s.userActionSubmitting}
              activeActionId={s.activeActionId}
              renderPagination={renderPagination}
            />
          )}

          {(s.activeTab === "ad-approvals" ||
            s.activeTab === "highlight-approvals" ||
            s.activeTab === "active-ads" ||
            s.activeTab === "active-highlights") && (
            <AdminCampaignQueueOrActiveSection
              mode={s.activeTab}
              loading={s.loading}
              items={
                s.activeTab === "ad-approvals"
                  ? s.pendingAds
                  : s.activeTab === "highlight-approvals"
                  ? s.pendingHighlights
                  : s.activeTab === "active-ads"
                  ? s.activeAds
                  : s.activeHighlights
              }
              count={
                s.activeTab === "ad-approvals"
                  ? s.pendingAdsCount
                  : s.activeTab === "highlight-approvals"
                  ? s.pendingHighlightsCount
                  : s.activeTab === "active-ads"
                  ? s.activeAdsCount
                  : s.activeHighlightsCount
              }
              page={
                s.activeTab === "ad-approvals"
                  ? s.pendingAdsPage
                  : s.activeTab === "highlight-approvals"
                  ? s.pendingHighlightsPage
                  : s.activeTab === "active-ads"
                  ? s.activeAdsPage
                  : s.activeHighlightsPage
              }
              setPage={
                s.activeTab === "ad-approvals"
                  ? s.setPendingAdsPage
                  : s.activeTab === "highlight-approvals"
                  ? s.setPendingHighlightsPage
                  : s.activeTab === "active-ads"
                  ? s.setActiveAdsPage
                  : s.setActiveHighlightsPage
              }
              searchQuery={s.searchQuery}
              setSearchQuery={s.setSearchQuery}
              activeAdsFilter={s.activeAdsFilter}
              setActiveAdsFilter={s.setActiveAdsFilter}
              onRunRolloverSweep={s.handleRunRolloverSweep}
              rolloverSweepLoading={s.rolloverSweepLoading}
              selectedCount={s.selectedActiveAdIds.length}
              onSelectAllEligible={s.selectAllVisibleActiveAds}
              onClearSelection={s.clearSelectedActiveAds}
              onBulkDeliveryAction={s.handleBulkDeliveryControl}
              bulkDeliveryLoading={s.bulkDeliveryLoading}
              renderCard={
                s.activeTab === "ad-approvals" || s.activeTab === "active-ads"
                  ? renderAdminAdCard
                  : renderAdminHighlightCard
              }
              renderPagination={renderPagination}
            />
          )}

          {s.activeTab === "ad-credits" && (
            <ErrorBoundary label="Ad credits manager">
              <AdminAdCreditsTab />
            </ErrorBoundary>
          )}

          {s.activeTab === "direct-post" && (
            <AdminDirectPostTab
              adForm={s.adForm}
              setAdForm={s.setAdForm}
              adFormFiles={s.adFormFiles}
              setAdFormFiles={s.setAdFormFiles}
              adLogoFile={s.adLogoFile}
              setAdLogoFile={s.setAdLogoFile}
              highlightForm={s.highlightForm}
              setHighlightForm={s.setHighlightForm}
              highlightFormFile={s.highlightFormFile}
              setHighlightFormFile={s.setHighlightFormFile}
              highlightLogoFile={s.highlightLogoFile}
              setHighlightLogoFile={s.setHighlightLogoFile}
              industriesList={s.industriesList}
              interestsList={s.interestsList}
              toggleIndustryFormSelection={s.toggleIndustryFormSelection}
              toggleInterestFormSelection={s.toggleInterestFormSelection}
              handlePostAdDirect={s.handlePostAdDirect}
              handlePostHighlightDirect={s.handlePostHighlightDirect}
              onJumpToNotifications={() => s.handleTabChange("send-notifications")}
              uploading={s.uploading}
            />
          )}

          {s.activeTab === "help-center" && (
            <AdminHelpCenterTab
              loading={s.loading}
              helpTickets={s.helpTickets}
              helpTicketsCount={s.helpTicketsCount}
              helpTicketsHasMore={s.helpTicketsHasMore}
              helpTicketsPage={s.helpTicketsPage}
              setHelpTicketsPage={s.setHelpTicketsPage}
              helpTicketSearch={s.helpTicketSearch}
              setHelpTicketSearch={s.setHelpTicketSearch}
              handleCloseTicket={s.handleCloseTicket}
              handleDeleteTicket={s.handleDeleteTicket}
              onRefreshTickets={() => void s.handleRefresh()}
              onTotalCountChange={s.setHelpTicketsCount}
              onOpenCountChange={s.setOpenHelpTicketsCount}
              currentAdminEmail={session.user?.email ?? undefined}
            />
          )}

          {s.activeTab === "send-notifications" && (
            <AdminSendNotificationsTab
              notificationTarget={s.notificationTarget}
              setNotificationTarget={s.setNotificationTarget}
              notificationTargetEmail={s.notificationTargetEmail}
              setNotificationTargetEmail={s.setNotificationTargetEmail}
              notificationTitle={s.notificationTitle}
              setNotificationTitle={s.setNotificationTitle}
              notificationMessage={s.notificationMessage}
              setNotificationMessage={s.setNotificationMessage}
              notificationSuccessMsg={s.notificationSuccessMsg}
              notificationErrorMsg={s.notificationErrorMsg}
              notificationLoading={s.notificationLoading}
              handleSendNotification={s.handleSendNotification}
            />
          )}

          {s.activeTab === "reported-ads" && (
            <AdminReportedAdsTab
              loading={s.loading}
              reportedAds={s.reportedAds}
              reportedAdsCount={s.reportedAdsCount}
              reportedAdsPage={s.reportedAdsPage}
              setReportedAdsPage={s.setReportedAdsPage}
              reportedAdsSearch={s.reportedAdsSearch}
              setReportedAdsSearch={s.setReportedAdsSearch}
              adActionLoading={s.adActionLoading}
              handleInspectAd={s.handleInspectAd}
              handleDeactivateReportedAd={s.handleDeactivateReportedAd}
              handleBlockReportedAdvertiser={s.handleBlockReportedAdvertiser}
              handleDismissReport={s.handleDismissReport}
              renderPagination={renderPagination}
            />
          )}

          {s.activeTab === "bookmark-messages" && (
            <AdminBookmarkMessagesTab
              onInspectAd={s.handleInspectAd}
              onSelectUser={s.handleSelectUserByEmail}
            />
          )}

          {s.activeTab === "recovery" && <AdminRecoveryTab />}

          {s.activeTab === "queues" && (
            <AdminQueuesTab
              dlqJobs={s.dlqJobs}
              dlqCount={s.dlqCount}
              dlqLoading={s.dlqLoading}
              dlqActionStatus={s.dlqActionStatus}
              handleRetryDlqAll={s.handleRetryDlqAll}
              handleClearDlqAll={s.handleClearDlqAll}
              handleRetryDlqSingle={s.handleRetryDlqSingle}
              adminRole={effectiveAdminRole}
            />
          )}

          {s.activeTab === "payout-management" && (
            <>
              <div>
                <h1 className={styles.sectionTitle}>Payouts & Queue Manager</h1>
                <p className={styles.sectionSubtitle}>
                  Float monitoring, batch execution, and retry controls.
                </p>
              </div>
              <AdminPayoutsTab />
            </>
          )}

          {s.activeTab === "master-statement" && (
            <>
              <div>
                <h1 className={styles.sectionTitle}>Platform Master Statement</h1>
                <p className={styles.sectionSubtitle}>
                  Platform transactions, ledger records, and statement export.
                </p>
              </div>
              <AdminMasterStatementTab />
            </>
          )}

          {s.activeTab === "reconciliation" && (
            <AdminReconciliationTab renderPagination={renderPagination} />
          )}

          {s.activeTab === "campaign-insights" && (
            <AdminCampaignInsightsTab renderPagination={renderPagination} />
          )}
        </main>
      </div>

      {activeChart && (
        <ErrorBoundary label="Metric chart" fallback={null}>
          <AdminMetricChartModal
            request={activeChart}
            onClose={() => setActiveChart(null)}
            formatCurrency={formatCurrency}
            showAdminBalance={s.showAdminBalance}
          />
        </ErrorBoundary>
      )}

      {(s.inspectingMarketAd || s.inspectingMarketAdId) && (
        <AdminAdIntelligenceModal
          adSummary={s.inspectingMarketAd}
          adId={s.inspectingMarketAdId}
          onClose={s.handleCloseMarketAdDetails}
          showAdminBalance={s.showAdminBalance}
          formatCurrency={formatCurrency}
          onSelectUser={s.handleSelectUserByEmail}
          suppressEscape={Boolean(s.selectedUser)}
        />
      )}

      <AdminDashboardModals
        selectedUser={s.selectedUser}
        setSelectedUser={s.setSelectedUser}
        userActionSubmitting={s.userActionSubmitting}
        activeActionId={s.activeActionId}
        handleAdjustBalance={s.handleAdjustBalance}
        handleSuspendUser={s.handleSuspendUser}
        handleDeleteUser={s.handleDeleteUser}
        handleToggleMonetization={s.handleToggleMonetization}
        handleUpdateUserProfile={s.handleUpdateUserProfile}
        handleUpdateSpecialRoles={s.handleUpdateSpecialRoles}
        handleToggleAgent={s.handleToggleAgent}
        handleBanAgent={s.handleBanAgent}
        handleRemoveFollower={s.handleRemoveFollower}
        handleRemoveAllFollowers={s.handleRemoveAllFollowers}
        handleDetachUplineAgent={s.handleDetachUplineAgent}
        handleDeactivateAccount={s.handleDeactivateAccount}
        handleResetClicks={s.handleResetClicks}
        editAdData={s.editAdData}
        setEditAdData={s.setEditAdData}
        handleSaveAdEdit={s.handleSaveAdEdit}
        editHighlightData={s.editHighlightData}
        setEditHighlightData={s.setEditHighlightData}
        handleSaveHighlightEdit={s.handleSaveHighlightEdit}
        interestsList={s.interestsList}
        inspectingAd={s.inspectingAd}
        setInspectingAd={s.setInspectingAd}
        handleDeactivateReportedAd={s.handleDeactivateReportedAd}
        banModalUser={s.banModalUser}
        setBanModalUser={s.setBanModalUser}
        banModalStatus={s.banModalStatus}
        setBanModalStatus={s.setBanModalStatus}
        banModalDays={s.banModalDays}
        setBanModalDays={s.setBanModalDays}
        banModalReason={s.banModalReason}
        setBanModalReason={s.setBanModalReason}
        banSubmitting={s.banSubmitting}
        handleExecuteAdBan={s.handleExecuteAdBan}
      />

      {s.deliveryControlAd && (
        <DeliveryControlModal
          ad={s.deliveryControlAd}
          endpoint="/api/admin/campaigns"
          isAdminMode
          onClose={() => s.setDeliveryControlAd(null)}
          onUpdated={s.handleAdminDeliveryControlUpdated}
        />
      )}
    </div>
  );
}

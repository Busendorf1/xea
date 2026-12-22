"use client";

import React from "react";
import styles from "./adminStyles";
import {
  useAdminBookmarkMessages,
  type AdminBookmarkMessageDetail,
  type AdminBookmarkMessageLeanRow,
  type AdminBookmarkMessagesConfig,
  type BookmarkModerationNoticeSummary,
} from "./useAdminBookmarkMessages";
import { BookmarkMessagesToolbar } from "./BookmarkMessagesToolbar";
import { BookmarkMessagesTable } from "./BookmarkMessagesTable";
import { BookmarkMessageDetailModal } from "./BookmarkMessageDetailModal";

export type {
  AdminBookmarkMessageLeanRow,
  BookmarkModerationNoticeSummary,
  AdminBookmarkMessageDetail,
};

export interface AdminBookmarkMessagesTabProps {
  onInspectAd: (adId: string) => void;
  onSelectUser?: (email: string) => void;
}

const PAGE_SIZE = 50;

const BOOKMARK_MESSAGES_CONFIG: AdminBookmarkMessagesConfig = {
  apiEndpoint: "/api/admin/bookmark-messages",
  detailQueryParams: { mode: "detail" },
  actions: {
    deleteMessage: "delete_message",
    suspendUser: "suspend_bookmark_user",
    permBanUser: "perm_ban_bookmark_user",
    liftRestriction: "lift_bookmark_restriction",
  },
};

export const AdminBookmarkMessagesTab = React.memo(function AdminBookmarkMessagesTab({
  onInspectAd,
  onSelectUser,
}: AdminBookmarkMessagesTabProps) {
  const state = useAdminBookmarkMessages(BOOKMARK_MESSAGES_CONFIG);

  const handleRefreshRef = React.useRef(state.handleRefresh);
  handleRefreshRef.current = state.handleRefresh;
  React.useEffect(() => {
    const onAdminRefresh = (e: Event) => {
      if ((e as CustomEvent<{ tab?: string }>).detail?.tab === "bookmark-messages") {
        handleRefreshRef.current();
      }
    };
    window.addEventListener("paayh:admin-refresh", onAdminRefresh);
    return () => window.removeEventListener("paayh:admin-refresh", onAdminRefresh);
  }, []);

  return (
    <>
      <BookmarkMessagesToolbar
        pageSize={PAGE_SIZE}
        searchInput={state.searchInput}
        filter={state.filter}
        restrictedFilterLabel="Restricted Advertisers"
        loading={state.loading}
        errorMsg={state.errorMsg}
        onSearchChange={state.handleSearchChange}
        onFilterChange={state.handleFilterChange}
        onRefresh={state.handleRefresh}
      />

      <BookmarkMessagesTable
        items={state.items}
        loading={state.loading}
        page={state.page}
        hasMore={state.hasMore}
        rowClassName={styles.bookmarkLeanRow}
        onOpenMessage={state.handleOpenMessage}
        onPrevPage={() => state.setPage((p) => Math.max(0, p - 1))}
        onNextPage={() => state.setPage((p) => p + 1)}
      />

      {state.selectedRow && (
        <BookmarkMessageDetailModal
          selectedRow={state.selectedRow}
          detailLoading={state.detailLoading}
          detailError={state.detailError}
          detailData={state.detailData}
          modalView={state.modalView}
          deleteReason={state.deleteReason}
          suspendDays={state.suspendDays}
          isCustomDays={state.isCustomDays}
          restrictionReason={state.restrictionReason}
          alsoDeleteMessage={state.alsoDeleteMessage}
          actionLoading={state.actionLoading}
          restrictionStatus={state.restrictionStatus}
          isRestricted={state.isRestricted}
          onInspectAd={onInspectAd}
          onSelectUser={onSelectUser}
          onClose={state.closeDetailModal}
          onClearSelected={state.clearSelectedMessage}
          onRetryDetail={() => {
            if (state.selectedRow) {
              void state.loadMessageDetail(state.selectedRow, true);
            }
          }}
          onDeleteReasonChange={state.setDeleteReason}
          onDeleteMessage={() => void state.handleDeleteMessage()}
          onStartModerationSubView={state.startModerationSubView}
          onLiftRestriction={() => void state.handleLiftRestriction()}
          onBackToInspect={() => state.setModalView("inspect")}
          onSelectPresetDays={(days) => {
            state.setIsCustomDays(false);
            state.setSuspendDays(days);
          }}
          onSelectCustomDays={() => state.setIsCustomDays(true)}
          onSuspendDaysChange={state.setSuspendDays}
          onRestrictionReasonChange={state.setRestrictionReason}
          onAlsoDeleteMessageChange={state.setAlsoDeleteMessage}
          onSubmitRestriction={state.handleSubmitRestriction}
        />
      )}
    </>
  );
});

export default AdminBookmarkMessagesTab;

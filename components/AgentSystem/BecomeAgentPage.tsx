"use client";

import React, { useState } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { Info } from "lucide-react";
import Button from "@/components/ui/Button";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import { buildInviteUrl } from "@/lib/utils/inviteLink";
import { useAgentNetwork, formatCompactCount } from "./useAgentNetwork";
import baseStyles from "./AgentSystem.module.css";
import pageStyles from "./BecomeAgentPage.module.css";

const styles = { ...baseStyles, ...pageStyles };

const AgentNetworkModal = dynamic(() => import("./AgentNetworkModal"), {
  ssr: false,
});

export function BecomeAgentPage({
  formatCurrency,
  userEmail,
}: {
  formatCurrency?: (val: number | string) => string;
  userEmail?: string | null;
}) {
  const {
    data,
    loadingMore,
    actionLoading,
    activeActionKey,
    feedback,
    setFeedback,
    registerAgent,
    triggerOptOutAction,
    refreshNetwork,
    loadMoreInvites,
  } = useAgentNetwork(userEmail);
  const [showNetworkModal, setShowNetworkModal] = useState(false);
  const [confirmAgentOptOut, setConfirmAgentOptOut] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const fmt = formatCurrency || ((v: number | string) => globalFormatCurrency(v));

  const copyInviteLink = async () => {
    if (typeof window === "undefined" || !data.referralCode) return;
    const inviteUrl = buildInviteUrl(data.referralCode, window.location.origin);
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {}
  };

  const isRegistering = Boolean(actionLoading && activeActionKey === "register");
  const isForcingOptOut = Boolean(actionLoading && activeActionKey === "force");

  return (
    <div className={styles.agentPageContainer}>
      <div className={styles.agentCard}>
        <div className={styles.agentHeaderRow}>
          <h1 className={styles.agentTitle}>Become an Agent</h1>
          {data.isAgent && <span className={styles.activeAgentPill}>Active</span>}
        </div>

        <ul className={styles.agentLinesList}>
          <li>
            Invite people with your link and earn <strong>1%</strong> from their earnings (deducted from the earner&apos;s share).
          </li>
          <li>
            When someone you invited becomes an Agent, you earn <strong>2%</strong> from their earnings (deducted from the earner&apos;s share).
          </li>
          <li>
            An asterisk (<strong>*</strong>) is used to identify Agents.
          </li>
          <li>
            View your followers and earnings anytime from <strong>Invites</strong> on your profile.
          </li>
          <li>
            Followers&apos; earnings credit your wallet automatically, subject to platform policies and inactivity rules (30-day monetization reset and 60-day dormant forfeiture).
          </li>
        </ul>

        {feedback && <div className={styles.feedbackBanner}>{feedback}</div>}

        <div className={styles.agentActionRow}>
          {!data.isAgent ? (
            <Button
              type="button"
              variant="primary"
              size="md"
              loading={isRegistering}
              disabled={actionLoading}
              className={styles.primaryAgentBtn}
              onClick={registerAgent}
            >
              Become an Agent
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="primary"
                size="md"
                disabled={actionLoading}
                className={styles.primaryAgentBtn}
                onClick={() => {
                  setFeedback(null);
                  refreshNetwork(true);
                  setShowNetworkModal(true);
                }}
              >
                {`Invites (${formatCompactCount(data.invitesCount)}) · ${fmt(data.totalAgentEarned)}`}
              </Button>

              {data.referralCode && (
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={actionLoading}
                  className={styles.secondaryAgentBtn}
                  onClick={copyInviteLink}
                >
                  {copiedLink ? "Copied!" : "Copy Invite Link"}
                </Button>
              )}

              <Button
                type="button"
                variant="outline"
                size="md"
                disabled={actionLoading}
                className={styles.secondaryAgentBtn}
                onClick={() => setConfirmAgentOptOut((prev) => !prev)}
              >
                Opt Out
              </Button>
            </>
          )}
        </div>

        {confirmAgentOptOut && data.isAgent && (
          <div className={styles.agentOptOutConfirmBox}>
            <div className={styles.infoNoticeRow}>
              <Info size={14} color="#6366f1" className={styles.infoNoticeIcon} />
              <span>Opting out deactivates your Agent status and removes both your referrer and your invites.</span>
            </div>
            <div className={styles.optOutActionsRow}>
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={isForcingOptOut}
                disabled={actionLoading}
                className={styles.btnPrimarySmall}
                onClick={async () => {
                  await triggerOptOutAction("force");
                  setConfirmAgentOptOut(false);
                }}
              >
                Confirm
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={actionLoading}
                className={styles.btnSecondarySmall}
                onClick={() => setConfirmAgentOptOut(false)}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>

      {showNetworkModal &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="notranslate" translate="no" lang="en" dir="ltr">
            <AgentNetworkModal
              data={data}
              initialTab="invites"
              actionLoading={actionLoading}
              activeActionKey={activeActionKey}
              feedback={feedback}
              formatCurrency={fmt}
              onClose={() => setShowNetworkModal(false)}
              onTriggerOptOut={triggerOptOutAction}
              onRegisterAgent={registerAgent}
              onRefresh={refreshNetwork}
              onLoadMoreInvites={loadMoreInvites}
              loadingMore={loadingMore}
              onNavigateToAgentPage={() => setShowNetworkModal(false)}
            />
          </div>,
          document.body
        )}
    </div>
  );
}

export default BecomeAgentPage;

"use client";

import React from "react";
import { Clock } from "lucide-react";
import Button from "@/components/ui/Button";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import type { UserProfile } from "./types";
import styles from "./DashboardModals.module.css";

interface InactivityWarningModalProps {
  user: UserProfile;
  dismissed: boolean;
  onDismiss: () => void;
}

/** Displays the 30-day inactive account warning banner/modal for non-exempt accounts. */
export default function InactivityWarningModal({
  user,
  dismissed,
  onDismiss,
}: InactivityWarningModalProps) {
  if (dismissed || isExemptFromBarriersAndInactivity(user?.email, user)) return null;

  const daysInactive =
    user.daysInactive ??
    (user.last_active_at
      ? Math.floor((Date.now() - new Date(user.last_active_at).getTime()) / (86400 * 1000))
      : 0);

  if (daysInactive < 30) return null;

  return (
    <div className={styles.inactivityModalBackdrop}>
      <div className={styles.inactivityModalCard}>
        <div className={styles.inactivityModalIcon}>
          <Clock size={26} />
        </div>
        <div>
          <h3 className={styles.inactivityModalTitle}>Inactive Account ({daysInactive} Days)</h3>
          <p className={styles.inactivityModalText}>
            Withdraw balance or view feed ads to keep your wallet active. Unclaimed balances forfeit after 60
            days of inactivity.
          </p>
        </div>
        <Button
          type="button"
          variant="primary"
          size="md"
          onClick={onDismiss}
          className={styles.inactivityModalBtn}
        >
          Got it
        </Button>
      </div>
    </div>
  );
}

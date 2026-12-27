"use client";

import React from "react";
import { RefreshCw } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "./adminStyles";

export interface DlqJob {
  id: string;
  name?: string;
  failedAt?: string | number;
  failedReason?: string;
  data?: any;
  rawPayload?: any;
}

interface AdminQueuesTabProps {
  dlqJobs: DlqJob[];
  dlqCount: number;
  dlqLoading: boolean;
  dlqActionStatus: string;
  handleRetryDlqAll: () => void;
  handleClearDlqAll: () => void;
  handleRetryDlqSingle: (id: string) => void;
  adminRole?: string;
}

export default function AdminQueuesTab({
  dlqJobs,
  dlqCount,
  dlqLoading,
  dlqActionStatus,
  handleRetryDlqAll,
  handleClearDlqAll,
  handleRetryDlqSingle,
  adminRole,
}: AdminQueuesTabProps) {
  const canClearDlq = adminRole === "L4_SUPER_ADMIN";
  return (
    <>
      <div className={styles.adminCls_96}>
        <div>
          <h1 className={styles.sectionTitle}>Dead Letter Queue</h1>
          <p className={styles.sectionSubtitle}>
            Failed background jobs and retry management.
          </p>
        </div>
        <div className={styles.adminCls_97}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={dlqLoading}
            disabled={dlqLoading || dlqJobs.length === 0}
            icon={<RefreshCw size={14} />}
            onClick={handleRetryDlqAll}
          >
            Retry All Failed Jobs ({dlqCount})
          </Button>
          {canClearDlq && (
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={dlqLoading}
              disabled={dlqLoading || dlqJobs.length === 0}
              onClick={handleClearDlqAll}
            >
              Clear DLQ
            </Button>
          )}
        </div>
      </div>

      {dlqActionStatus && (
        <div className={styles.adminCls_99}>
          {dlqActionStatus}
        </div>
      )}

      {dlqLoading ? (
        <div className={styles.loadingText}>Fetching DLQ entries from Redis...</div>
      ) : dlqJobs.length === 0 ? (
        <div className={styles.emptyState}>No failed background queue jobs. All systems operational!</div>
      ) : (
        <div className={styles.cardsGrid}>
          {dlqJobs.map((job) => (
            <div key={job.id} className={styles.cardItem}>
              <div className={styles.cardHeader}>
                <div>
                  <h3 className={styles.cardTitle}>Job: {job.name || job.id}</h3>
                  <span className={styles.cardMeta}>
                    Failed at: {job.failedAt ? new Date(job.failedAt).toLocaleString() : "Unknown"}
                  </span>
                </div>
                <span className={styles.adminCls_100}>
                  FAILED
                </span>
              </div>

              <div className={styles.cardBody}>
                <div className={styles.adminCls_101}>
                  <strong>Reason:</strong> {job.failedReason || "Exhausted retry limits"}
                </div>
                <pre className={styles.adminCls_102}>
                  {JSON.stringify(job.data || job.rawPayload || {}, null, 2)}
                </pre>
              </div>

              <div className={styles.cardFooter}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={dlqLoading}
                  disabled={dlqLoading}
                  onClick={() => handleRetryDlqSingle(job.id)}
                >
                  Retry Job
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

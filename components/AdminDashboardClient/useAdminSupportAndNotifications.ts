"use client";

import React, { useEffect, useRef } from "react";
import { adminNotificationSchema } from "@/lib/validationSchemas";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import {
  ADMIN_BEHAVIORAL_SEGMENTS,
  type AdminNotificationTarget,
} from "@/lib/targeting/behavioralSegmentDefs";

interface UseAdminSupportAndNotificationsParams {
  setLoading: (l: boolean) => void;
  helpTickets: any[];
  setHelpTickets: React.Dispatch<React.SetStateAction<any[]>>;
  helpTicketsPage: number;
  helpTicketSearch: string;
  setHelpTicketsCount: (c: number) => void;
  setHelpTicketsHasMore?: (hasMore: boolean | undefined) => void;
  notificationTarget: AdminNotificationTarget;
  notificationTargetEmail: string;
  setNotificationTargetEmail: (s: string) => void;
  notificationTitle: string;
  setNotificationTitle: (s: string) => void;
  notificationMessage: string;
  setNotificationMessage: (s: string) => void;
  setNotificationLoading: (l: boolean) => void;
  setNotificationSuccessMsg: (s: string) => void;
  setNotificationErrorMsg: (s: string) => void;
}

export function useAdminSupportAndNotifications({
  setLoading,
  helpTickets,
  setHelpTickets,
  helpTicketsPage,
  helpTicketSearch,
  setHelpTicketsCount,
  setHelpTicketsHasMore,
  notificationTarget,
  notificationTargetEmail,
  setNotificationTargetEmail,
  notificationTitle,
  setNotificationTitle,
  notificationMessage,
  setNotificationMessage,
  setNotificationLoading,
  setNotificationSuccessMsg,
  setNotificationErrorMsg,
}: UseAdminSupportAndNotificationsParams) {
  const { alertDialog, confirmDialog } = useAdminDialog();
  const ticketsSeqRef = useRef(0);
  const ticketsAbortRef = useRef<AbortController | null>(null);
  const notifSubmittingRef = useRef(false);

  useEffect(() => {
    return () => {
      ticketsAbortRef.current?.abort();
    };
  }, []);

  const fetchHelpTickets = async (page: number, search: string, fresh = false, silent = false) => {
    ticketsAbortRef.current?.abort();
    const controller = new AbortController();
    ticketsAbortRef.current = controller;
    const seq = ++ticketsSeqRef.current;

    if (!silent && helpTickets.length === 0) setLoading(true);
    try {
      const res = await fetch(
        `/api/admin/help-tickets?page=${page}&limit=10&search=${encodeURIComponent(search || "")}${
          fresh ? "&fresh=true" : ""
        }`,
        { cache: "no-store", signal: controller.signal }
      );
      if (!res.ok) throw new Error("Failed to fetch help tickets");
      const json = await res.json();
      if (seq !== ticketsSeqRef.current) return;
      setHelpTickets(json.tickets || []);
      setHelpTicketsCount(json.count || 0);
      setHelpTicketsHasMore?.(typeof json.hasMore === "boolean" ? json.hasMore : undefined);
    } catch (e: any) {
      if (e?.name === "AbortError" || seq !== ticketsSeqRef.current) return;
      console.error("Error fetching help tickets:", e);
      if (helpTickets.length === 0) {
        setHelpTickets([]);
        setHelpTicketsCount(0);
        setHelpTicketsHasMore?.(false);
      }
    } finally {
      if (seq === ticketsSeqRef.current && !silent) setLoading(false);
    }
  };

  const handleCloseTicket = async (
    ticket: any,
    options?: {
      skipRefresh?: boolean;
      resolutionNote?: string;
      onResolutionNoteNotSaved?: () => void;
    }
  ): Promise<boolean> => {
    const ticketId = typeof ticket === "string" ? ticket : ticket.id;
    const confirmed = await confirmDialog(
      "Are you sure you want to mark this support ticket as CLOSED? The user will be notified and the full ticket history will remain preserved.",
      "Close Support Ticket",
      false
    );
    if (!confirmed) return false;

    const now = new Date().toISOString();
    const previousTicketSnapshot = helpTickets.find((t) => t.id === ticketId) ?? null;

    setHelpTickets((prev) =>
      prev.map((t) =>
        t.id === ticketId
          ? {
              ...t,
              status: "closed",
              resolved_at: now,
              ...(options?.resolutionNote !== undefined
                ? { resolution_note: options.resolutionNote || null }
                : {}),
            }
          : t
      )
    );

    try {
      const res = await fetch("/api/admin/help-tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "close",
          ticketId,
          ...(options?.resolutionNote !== undefined
            ? { resolutionNote: options.resolutionNote }
            : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "Failed to close ticket");

      if (data.resolutionNoteSaved === false) {
        options?.onResolutionNoteNotSaved?.();
        if (previousTicketSnapshot) {
          setHelpTickets((prev) =>
            prev.map((t) =>
              t.id === ticketId
                ? {
                    ...t,
                    resolution_note: previousTicketSnapshot.resolution_note ?? null,
                  }
                : t
            )
          );
        }
        await alertDialog(
          "Ticket marked as CLOSED and notification sent, but the resolution note could not be saved because the latest help center migration is not applied.",
          "Ticket Closed (Note Not Saved)"
        );
      } else {
        await alertDialog(
          "Ticket marked as CLOSED. Notification sent to user and full history remains preserved.",
          "Ticket Closed"
        );
      }
      if (!options?.skipRefresh) {
        await fetchHelpTickets(helpTicketsPage, helpTicketSearch, true);
      }
      return true;
    } catch (e: any) {
      if (options?.skipRefresh) {
        if (previousTicketSnapshot) {
          setHelpTickets((prev) =>
            prev.map((t) => (t.id === ticketId ? previousTicketSnapshot : t))
          );
        }
      } else {
        await fetchHelpTickets(helpTicketsPage, helpTicketSearch, true);
      }
      await alertDialog("Failed to close ticket: " + e.message, "Error");
      return false;
    }
  };

  const handleDeleteTicket = async (
    ticketId: string,
    options?: { skipRefresh?: boolean }
  ): Promise<boolean> => {
    const confirmed = await confirmDialog(
      "Are you sure you want to PERMANENTLY delete this support ticket?",
      "Delete Support Ticket",
      true
    );
    if (!confirmed) return false;

    try {
      const res = await fetch("/api/admin/help-tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", ticketId }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "Failed to delete ticket");

      setHelpTickets((prev) => prev.filter((t) => t.id !== ticketId));
      await alertDialog("Ticket deleted successfully.", "Ticket Deleted");
      if (!options?.skipRefresh) {
        await fetchHelpTickets(helpTicketsPage, helpTicketSearch, true);
      }
      return true;
    } catch (e: any) {
      await alertDialog("Failed to delete ticket: " + e.message, "Error");
      return false;
    }
  };

  const handleSendNotification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (notifSubmittingRef.current) return;

    setNotificationSuccessMsg("");
    setNotificationErrorMsg("");

    const validation = adminNotificationSchema.safeParse({
      title: notificationTitle.trim(),
      message: notificationMessage.trim(),
      target: notificationTarget,
      targetEmail: notificationTarget === "user" ? notificationTargetEmail.trim() : "",
      targetEmails:
        notificationTarget === "custom_emails" ? notificationTargetEmail.trim() : "",
    });

    if (!validation.success) {
      setNotificationErrorMsg(
        validation.error.issues[0]?.message || "Invalid notification input."
      );
      return;
    }

    if (notificationTarget !== "user") {
      const matchedSegment = ADMIN_BEHAVIORAL_SEGMENTS.find(
        (s) => s.id === notificationTarget
      );
      const audienceLabel =
        notificationTarget === "all"
          ? "ALL registered users"
          : notificationTarget === "custom_emails"
            ? "the listed specific accounts"
            : `${matchedSegment?.label || notificationTarget} segment`;
      const confirmed = await confirmDialog(
        `Broadcast "${notificationTitle.trim()}" to ${audienceLabel}? This publishes 1 targeted announcement row in O(1) and refreshes notification caches immediately.`,
        "Confirm Broadcast",
        false
      );
      if (!confirmed) return;
    }

    const idempotencyKey = crypto.randomUUID();
    notifSubmittingRef.current = true;
    setNotificationLoading(true);
    try {
      const res = await fetch("/api/admin/notifications/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          idempotencyKey,
          target: notificationTarget,
          title: notificationTitle.trim(),
          message: notificationMessage.trim(),
          targetEmail:
            notificationTarget === "user"
              ? notificationTargetEmail.trim()
              : undefined,
          targetEmails:
            notificationTarget === "custom_emails"
              ? notificationTargetEmail.trim()
              : undefined,
        }),
      });

      const data = await res.json();
      if (res.ok) {
        setNotificationSuccessMsg(
          data.deduplicated
            ? "Duplicate submission suppressed — notification already delivered."
            : notificationTarget === "user"
              ? `Direct notification delivered to ${notificationTargetEmail.trim()}!`
              : notificationTarget === "custom_emails"
                ? `Targeted announcement published to ${data.recipientCount ?? "selected"} account(s) (O(1) broadcast)!`
                : `Broadcast published for segment "${notificationTarget}" (1 row in global_announcements • L1+Redis invalidated)!`
        );
        setNotificationTitle("");
        setNotificationMessage("");
        setNotificationTargetEmail("");
      } else {
        setNotificationErrorMsg(data.error || "Failed to send notifications.");
      }
    } catch (err: any) {
      setNotificationErrorMsg(err.message || "Failed to send notifications.");
    } finally {
      notifSubmittingRef.current = false;
      setNotificationLoading(false);
    }
  };

  return {
    fetchHelpTickets,
    handleCloseTicket,
    handleDeleteTicket,
    handleSendNotification,
  };
}

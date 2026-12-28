"use client";

import React, { useState, useEffect } from "react";
import styles from "./page.module.css";
import { MessageCircle, Send, Inbox, AlertTriangle, CheckCircle2 } from "lucide-react";
import { motion } from "framer-motion";
import { helpSchema } from "@/lib/validationSchemas";
import { useI18n } from "@/lib/i18n/I18nProvider";

interface HelpCenterProps {
  session: {
    user?: {
      email?: string | null;
      name?: string | null;
    };
  } | null;
}

const CATEGORIES = [
  "Account Issue",
  "Ad or Highlight Problem",
  "Payment / Earnings",
  "Suspended Account",
  "Bug Report",
  "Collaboration",
  "Information Request",
  "Other",
];

export default function HelpCenter({ session }: HelpCenterProps) {
  const { t } = useI18n();
  const userEmail = session?.user?.email ?? null;
  const categoryLabelMap: Record<string, string> = {
    "Account Issue": t("help.catAccount", "Account Issue"),
    "Ad or Highlight Problem": t("help.catAdProblem", "Ad or Highlight Problem"),
    "Payment / Earnings": t("help.catPayment", "Payment / Earnings"),
    "Suspended Account": t("help.catSuspended", "Suspended Account"),
    "Bug Report": t("help.catBug", "Bug Report"),
    Collaboration: t("help.catCollab", "Collaboration"),
    "Information Request": t("help.catInfo", "Information Request"),
    Other: t("help.catOther", "Other"),
  };
  const [userHandle, setUserHandle] = useState<string>("");

  const [form, setForm] = useState({
    name: session?.user?.name ?? "",
    email: "",
    category: CATEGORIES[0],
    subject: "",
    message: "",
  });

  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [tickets, setTickets] = useState<any[]>([]);
  const [loadingTickets, setLoadingTickets] = useState(false);

  // Fetch user profile username from DB
  useEffect(() => {
    if (!userEmail) return;
    const controller = new AbortController();
    const fetchProfile = async () => {
      try {
        const res = await fetch("/api/profile", { signal: controller.signal });
        if (res.ok) {
          const data = await res.json();
          if (data.username) {
            const formatted = `@${String(data.username).replace(/^@/, "")}`;
            setUserHandle(formatted);
            setForm((prev) => ({
              ...prev,
              email: formatted,
              name: prev.name || data.username,
            }));
          }
        }
      } catch (err: any) {
        if (err?.name !== "AbortError") {
          console.error("Failed to fetch profile for HelpCenter:", err);
        }
      }
    };
    fetchProfile();
    return () => controller.abort();
  }, [userEmail]);

  // Fetch existing tickets for logged-in user via secure API route
  useEffect(() => {
    if (!userEmail) return;
    const controller = new AbortController();
    const fetchTickets = async () => {
      setLoadingTickets(true);
      try {
        const res = await fetch("/api/helpcenter", { signal: controller.signal });
        if (res.ok) {
          const json = await res.json();
          const data = json?.tickets || [];
          const validTickets = data.filter((t: any) => {
            if (t.status === "resolved" || t.status === "closed") {
              if (t.resolved_at) {
                const resolvedTime = new Date(t.resolved_at).getTime();
                const twentyFourHours = 24 * 60 * 60 * 1000;
                if (Date.now() - resolvedTime > twentyFourHours) return false;
              }
            }
            return true;
          });
          setTickets(validTickets);
        }
      } catch (err: any) {
        if (err?.name !== "AbortError") {
          console.error("Failed to fetch tickets:", err);
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoadingTickets(false);
        }
      }
    };
    fetchTickets();
    return () => controller.abort();
  }, [userEmail, success]);

  // Auto-select category and pre-fill report details from URL query parameters
  useEffect(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const cat = params.get("category");
      const reportAdId = params.get("reportAdId");
      const advertiserEmail = params.get("advertiserEmail");
      const reportType = params.get("type");
      const alreadyReported = params.get("reported") === "1";

      if (reportAdId) {
        const subjectText = reportType === "advertiser"
          ? `Report Advertiser: ${advertiserEmail || "Unknown"} (Ad ID: ${reportAdId})`
          : reportType === "dont_show"
          ? `Don't Show This Ad Again (Ad ID: ${reportAdId})`
          : `Report Ad ID: ${reportAdId}`;

        const defaultMessage = reportType === "dont_show"
          ? `Reason for hiding this ad from my feed: `
          : alreadyReported
          ? `This ${reportType === "advertiser" ? "advertiser" : "ad"} has already been blocked from my feed. Additional details: `
          : `Reason for reporting this ${reportType === "advertiser" ? "advertiser" : "ad"}: `;

        setForm((prev) => ({
          ...prev,
          category: "Ad or Highlight Problem",
          subject: subjectText,
          message: prev.message || defaultMessage,
        }));
      } else if (cat && CATEGORIES.includes(cat)) {
        setForm((prev) => ({ ...prev, category: cat }));
      }
    }
  }, []);

  const isPrefillOnlyMessage = (msg: string) => {
    const trimmed = msg.trim();
    return (
      !trimmed ||
      trimmed === "Reason for hiding this ad from my feed:" ||
      trimmed.endsWith("Additional details:") ||
      trimmed.endsWith("Reason for reporting this ad:") ||
      trimmed.endsWith("Reason for reporting this advertiser:") ||
      trimmed.endsWith("Reason for hiding this ad from my feed:")
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFieldErrors({});
    setError("");

    if (!userEmail) {
      setError("Please sign in with Google or Apple to submit a ticket, or email support@paayh.com for locked-out account appeals.");
      return;
    }

    const trimmedMsg = form.message.trim();
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("reportAdId") && isPrefillOnlyMessage(trimmedMsg)) {
        setFieldErrors({ message: "Please add details about the issue before submitting." });
        setError("Please describe the issue before submitting your report.");
        return;
      }
    }

    const submissionHandle = form.email.trim() || userHandle || "@member";
    const payload = { ...form, email: submissionHandle };

    const result = helpSchema.safeParse(payload);
    if (!result.success) {
      const errs: Record<string, string> = {};
      result.error.issues.forEach((issue) => {
        const key = issue.path[0] as string;
        if (!errs[key]) errs[key] = issue.message;
      });
      setFieldErrors(errs);
      setError("Please fix the errors below before submitting.");
      return;
    }

    setSubmitting(true);

    try {
      const response = await fetch("/api/helpcenter", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      const resData = await response.json();
      if (!response.ok) {
        setError(resData.error || "Failed to submit. Please try again.");
      } else {
        // Also persist report / detailed reason in ad_reports if reporting an ad from Help Center
        if (typeof window !== "undefined") {
          const params = new URLSearchParams(window.location.search);
          const reportAdId = params.get("reportAdId");
          const alreadyReported = params.get("reported") === "1";
          const hasCustomDetails = !isPrefillOnlyMessage(trimmedMsg);

          if (reportAdId && (!alreadyReported || hasCustomDetails)) {
            await fetch("/api/campaigns/report", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "same-origin",
              body: JSON.stringify({
                adId: reportAdId,
                advertiserEmail: params.get("advertiserEmail") || "",
                reportType: params.get("type") || "ad",
                reason: trimmedMsg,
              }),
            }).catch((err) => console.error("Failed to update report reason:", err));
          }
        }

        setSuccess(true);
        setForm({
          name: session?.user?.name ?? "",
          email: userHandle || "",
          category: CATEGORIES[0],
          subject: "",
          message: "",
        });
        if (typeof window !== "undefined" && window.history.replaceState) {
          window.history.replaceState({}, document.title, window.location.pathname);
        }
        setTimeout(() => setSuccess(false), 5000);
      }
    } catch (insertErr: any) {
      setError("Something went wrong, please try again.");
      console.error(insertErr);
    } finally {
      setSubmitting(false);
    }
  };

  const statusBadge = (status: string) => {
    if (status === "resolved" || status === "closed") return styles.badgeClosed;
    if (status === "replied") return styles.badgeReplied;
    return styles.badgeOpen;
  };

  const getStatusLabel = (status: string) => {
    if (status === "resolved" || status === "closed") return "RESOLVED (Deletes in 24h)";
    if (status === "replied") return "REPLIED";
    return "OPEN";
  };

  return (
    <div className={styles.container}>
      {/* Hero */}
      <div className={styles.hero}>
        <div className={styles.heroIcon}>
          <MessageCircle size={28} color="#fff" />
        </div>
        <h1 className={styles.heroTitle}>{t("help.title", "Help Center")}</h1>
        <p className={styles.heroSubtitle}>
          {t("help.subtitle", "Have a problem or question? Send us a message below. We'll respond and you'll see our reply right here.")}
        </p>
      </div>

      {/* Submit Form */}
      <div className={styles.formCard}>
        <h2>
          <Send size={18} className={styles.headerPrimaryIcon} />
          {t("help.submitTicket", "Submit a Request")}
        </h2>
        {!userEmail && (
          <div className={styles.loginPrompt} style={{ marginBottom: "1.25rem" }}>
            <p>
              Sign in with{" "}
              <a href="/auth/login?connection=google-oauth2&returnTo=%2Fhelp">Google</a>{" "}
              or{" "}
              <a href="/auth/login?connection=apple&returnTo=%2Fhelp">Apple</a>{" "}
              to submit a tracked support ticket. Locked out or appealing a suspended account? Email{" "}
              <a href="mailto:support@paayh.com">support@paayh.com</a> directly.
            </p>
          </div>
        )}
        <form onSubmit={handleSubmit}>
          <div className={styles.formGrid}>
            <div className={styles.formGroup}>
              <label htmlFor="help-name" className={styles.formLabel}>{t("help.name", "Your Name")}</label>
              <input
                id="help-name"
                type="text"
                className={styles.inputField}
                placeholder={t("help.name", "Full name")}
                maxLength={100}
                value={form.name}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="help-handle" className={styles.formLabel}>{t("help.handle", "Username / Handle")} *</label>
              <input
                id="help-handle"
                type="text"
                required
                className={styles.inputField}
                placeholder={userEmail ? "Loading @username..." : "@username"}
                value={form.email}
                aria-invalid={Boolean(fieldErrors.email)}
                aria-describedby={fieldErrors.email ? "help-handle-error" : undefined}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
                readOnly={!!userEmail}
              />
              {fieldErrors.email && (
                <span id="help-handle-error" className={styles.fieldError}>
                  {fieldErrors.email}
                </span>
              )}
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="help-category" className={styles.formLabel}>{t("help.category", "Category")}</label>
              <select
                id="help-category"
                className={styles.selectField}
                value={form.category}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
              >
                {CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {categoryLabelMap[cat] || cat}
                  </option>
                ))}
              </select>
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="help-subject" className={styles.formLabel}>{t("help.subject", "Subject")} *</label>
              <input
                id="help-subject"
                type="text"
                required
                maxLength={150}
                className={styles.inputField}
                placeholder={t("help.subjectPlaceholder", "Brief description of your issue")}
                value={form.subject}
                aria-invalid={Boolean(fieldErrors.subject)}
                aria-describedby={fieldErrors.subject ? "help-subject-error" : undefined}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, subject: e.target.value })}
              />
              {fieldErrors.subject && (
                <span id="help-subject-error" className={styles.fieldError}>
                  {fieldErrors.subject}
                </span>
              )}
            </div>

            <div className={styles.formGroupFull}>
              <label htmlFor="help-message" className={styles.formLabel}>{t("help.message", "Message")} *</label>
              <textarea
                id="help-message"
                required
                maxLength={2000}
                className={styles.textareaField}
                placeholder={t("help.messagePlaceholder", "Describe your issue in detail...")}
                value={form.message}
                aria-invalid={Boolean(fieldErrors.message)}
                aria-describedby={fieldErrors.message ? "help-message-error" : undefined}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, message: e.target.value })}
              />
              {fieldErrors.message && (
                <span id="help-message-error" className={styles.fieldError}>
                  {fieldErrors.message}
                </span>
              )}
            </div>
          </div>

          {error && (
            <div className={styles.errorBanner}>
              <AlertTriangle size={15} className={styles.bannerIcon} />
              <span>{error}</span>
            </div>
          )}
          {success && (
            <div className={styles.successBanner}>
              <CheckCircle2 size={15} className={styles.bannerIcon} />
              <span>{t("help.successBody", "Your request was submitted! We'll get back to you soon.")}</span>
            </div>
          )}

          <motion.button
            whileTap={{ scale: 0.97 }}
            type="submit"
            className={styles.submitBtn}
            disabled={!userEmail || submitting}
          >
            {submitting
              ? t("help.sending", "Sending...")
              : userEmail
              ? t("help.sendBtn", "Send Message")
              : t("common.signIn", "Sign in to Submit")}
          </motion.button>
        </form>
      </div>

      {/* My Tickets */}
      <div className={styles.ticketsCard}>
        <h2>
          <Inbox size={18} className={styles.headerPrimaryIcon} />
          {t("help.myTickets", "My Submitted Requests")}
        </h2>

        {!userEmail ? (
          <div className={styles.loginPrompt}>
            <p>
              Sign in with{" "}
              <a href="/auth/login?connection=google-oauth2&returnTo=%2Fhelp">Google</a>{" "}
              or{" "}
              <a href="/auth/login?connection=apple&returnTo=%2Fhelp">Apple</a>{" "}
              to see your submitted requests and replies.
            </p>
          </div>
        ) : loadingTickets ? (
          <div className={styles.emptyState}>{t("help.loadingTickets", "Loading your tickets...")}</div>
        ) : tickets.length === 0 ? (
          <div className={styles.emptyState}>
            {t("help.noTickets", "No requests submitted yet. Use the form above to get help.")}
          </div>
        ) : (
          tickets.map((ticket) => (
            <motion.div
              key={ticket.id}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2 }}
              className={styles.ticketItem}
            >
              <div className={styles.ticketHeader}>
                <span className={styles.ticketSubject}>{ticket.subject}</span>
                <div className={styles.ticketMeta}>
                  <span className={`${styles.badge} ${statusBadge(ticket.status)}`}>
                    {getStatusLabel(ticket.status)}
                  </span>
                  <span className={styles.ticketDate}>
                    {new Date(ticket.created_at).toLocaleDateString("en-GB", {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                    })}
                  </span>
                </div>
              </div>
              <span className={styles.ticketCategory}>
                {categoryLabelMap[ticket.category] || ticket.category}
              </span>
              <p className={styles.ticketMessage}>{ticket.message}</p>

              {ticket.admin_reply && (
                <div className={styles.responseBox}>
                  <div className={styles.responseLabel}>
                    
                    <span>{t("help.supportReply", "Admin Response")}</span>
                  </div>
                  <p className={styles.responseText}>{ticket.admin_reply}</p>
                  {ticket.replied_at && (
                    <p className={styles.ticketRepliedAt}>
                      Replied{" "}
                      {new Date(ticket.replied_at).toLocaleDateString("en-GB", {
                        day: "numeric",
                        month: "short",
                        year: "numeric",
                      })}
                    </p>
                  )}
                </div>
              )}
            </motion.div>
          ))
        )}
      </div>
    </div>
  );
}

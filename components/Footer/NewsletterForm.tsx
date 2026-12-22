"use client";

import React, { useState } from "react";
import styles from "./page.module.css";
import { newsletterSchema } from "@/lib/validationSchemas";
import { Info } from "lucide-react";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import Button from "@/components/ui/Button";

export default function NewsletterForm() {
  const [newsletterSubmitting, setNewsletterSubmitting] = useState(false);

  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (newsletterSubmitting) return;
        const form = e.currentTarget;
        const emailInput = form.elements.namedItem("newsletterEmail") as HTMLInputElement;
        const rawEmail = emailInput?.value || "";

        const parseResult = newsletterSchema.safeParse({ email: rawEmail });
        if (!parseResult.success) {
          showAppleAlert(parseResult.error.issues[0]?.message || "Please enter a valid email address.", "warning");
          return;
        }

        setNewsletterSubmitting(true);
        try {
          const res = await fetch("/api/newsletter/subscribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: parseResult.data.email }),
          });
          let data: { error?: string; message?: string } | null = null;
          try {
            data = await res.json();
          } catch {
            data = null;
          }
          if (!res.ok) {
            showAppleAlert(
              data?.error || "Unable to subscribe right now. Please try again shortly.",
              "error"
            );
          } else if (data?.error) {
            showAppleAlert(data.error, "error");
          } else {
            showAppleAlert(
              data?.message || "Thank you for subscribing to Paayh updates.",
              "success",
              "Subscribed"
            );
            if (emailInput) emailInput.value = "";
          }
        } catch {
          showAppleAlert(
            "Network error. Please check your connection and try again.",
            "error"
          );
        } finally {
          setNewsletterSubmitting(false);
        }
      }}
      className={styles.newsletterForm}
    >
      <input
        type="email"
        name="newsletterEmail"
        placeholder="Enter your email"
        required
        disabled={newsletterSubmitting}
        className={styles.newsletterInput}
      />
      <Button
        type="submit"
        variant="primary"
        size="md"
        loading={newsletterSubmitting}
        disabled={newsletterSubmitting}
        className={styles.newsletterBtn}
      >
        Subscribe
      </Button>

      <div className={styles.newsletterPrivacy}>
        <Info size={14} color="#6366f1" className={styles.newsletterPrivacyIcon} />
        <span>
          <strong>Privacy Notice:</strong> Your email is stored securely on access-controlled servers strictly for Paayh updates and is never publicly displayed or shared.
        </span>
      </div>
    </form>
  );
}

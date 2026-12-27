"use client";

import React, { useState, useEffect } from "react";
import { CANONICAL_WEB_ORIGIN, buildInviteUrl } from "@/lib/utils/inviteLink";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./page.module.css";

interface InviteLinkProps {
  username: string;
  referralCode?: string | null;
}

export default function InviteLink({ username, referralCode }: InviteLinkProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [resolvedCode, setResolvedCode] = useState<string>(referralCode || "");
  const [inviteUrl, setInviteUrl] = useState("");

  useEffect(() => {
    if (referralCode) {
      setResolvedCode(referralCode);
    }
  }, [referralCode]);

  useEffect(() => {
    const handleAgentSync = (e: Event) => {
      const custom = e as CustomEvent;
      if (custom.detail?.referralCode) {
        setResolvedCode(custom.detail.referralCode);
      }
    };
    window.addEventListener("paayh:agent_network_loaded", handleAgentSync);
    return () => {
      window.removeEventListener("paayh:agent_network_loaded", handleAgentSync);
    };
  }, []);

  useEffect(() => {
    const cleanFallback = (username || "").split("@")[0];
    const codeParam = resolvedCode || cleanFallback;
    const origin = typeof window !== "undefined" ? window.location.origin : CANONICAL_WEB_ORIGIN;
    setInviteUrl(buildInviteUrl(codeParam, origin));
  }, [username, resolvedCode]);

  const handleCopy = async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy link:", err);
    }
  };

  return (
    <div className={styles.inviteCard}>
      <h4 className={styles.inviteHeader}>{t("invite.title", "Invite Friends")}</h4>
      <p className={styles.inviteText}>{t("invite.subtitle", "Share Paayh with your network and earn together.")}</p>
      <div className={styles.inviteLinkContainer}>
        <input
          type="text"
          readOnly
          value={inviteUrl}
          className={styles.inviteInput}
          onClick={handleCopy}
        />
        <button onClick={handleCopy} className={styles.copyBtn}>
          {copied ? t("invite.copied", "Copied!") : t("invite.copy", "Copy")}
        </button>
      </div>
    </div>
  );
}

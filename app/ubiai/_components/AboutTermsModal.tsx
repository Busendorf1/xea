"use client";

import React from "react";
import { X } from "lucide-react";
import styles from "../ubiai.module.css";

interface AboutTermsModalProps {
  onClose: () => void;
}

export default function AboutTermsModal({ onClose }: AboutTermsModalProps) {
  return (
    <div role="presentation" className={styles.modalBackdrop} onClick={onClose}>
      <div
        className={styles.modalDialog}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className={styles.modalHeader}>
          <h2 className={styles.modalTitle}>About &amp; Terms</h2>
          <button
            type="button"
            onClick={onClose}
            className={styles.modalClose}
            aria-label="Close dialog"
          >
            <X size={16} />
          </button>
        </div>

        <section className={styles.modalSection}>
          <h3>What is this?</h3>
          <p>
            A parody game to test your sanity against the insanity of agentic AI assistants.
            A simple request—“Make one button blue. Change nothing else.”—becomes a saga of
            shared design tokens, gradients, color chemistry, and consent architecture.
          </p>
        </section>

        <section className={styles.modalSection}>
          <h3>Who made it?</h3>
          <p>
            Inspired by the viral comedy masterpiece{" "}
            <a
              href="https://opusfived.dev/"
              target="_blank"
              rel="noreferrer"
              className={styles.modalLink}
            >
              opusfived.dev
            </a>{" "}
            by Miloš, integrated into this project as <strong>ubiai</strong>.
          </p>
        </section>

        <section className={styles.modalSection}>
          <h3>Am I talking to a real AI instance?</h3>
          <p>No. The misery is hand-curated.</p>
        </section>

        <section className={styles.modalSection}>
          <h3>Are you affiliated with Anthropic or OpenAI?</h3>
          <p>I wish. But no.</p>
        </section>

        <section className={styles.modalSection}>
          <h3>Legal &amp; Parody</h3>
          <p>
            Work of parody, obviously, no infringement intent, and if you think it’s a good
            idea to sue someone so petty as to make this game, please do.
          </p>
        </section>

        <section className={styles.modalSection}>
          <h3>Privacy</h3>
          <p>
            No tracking or profiling. One essential local storage entry lets you resume
            progress across sessions.
          </p>
        </section>

        <p className={styles.modalCaveat}>One honest caveat, though…</p>
      </div>
    </div>
  );
}

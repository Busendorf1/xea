import React from "react";
import Link from "next/link";
import { FileQuestion, ArrowLeft } from "lucide-react";
import styles from "./not-found.module.css";

export default function NotFound() {
  return (
    <main className={styles.container}>
      <div className={styles.content}>
        <div className={styles.iconCircle} aria-hidden="true">
          <FileQuestion size={28} strokeWidth={1.75} />
        </div>

        <span className={styles.badge}>Error 404</span>

        <h1 className={styles.title}>Page not found</h1>

        <p className={styles.subtitle}>
          The link you followed may be broken or the page may have been removed.
        </p>

        <div className={styles.actionGroup}>
          <Link href="/" className={styles.homeButton}>
            <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
            <span>Return to Home</span>
          </Link>
        </div>
      </div>
    </main>
  );
}

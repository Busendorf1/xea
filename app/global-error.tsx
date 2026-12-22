"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";
import styles from "./global-error.module.css";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    try {
      Sentry.captureException(error);
    } catch {
      // Never throw inside the last-resort global error boundary
    }
  }, [error]);

  return (
    <html lang="en">
      <body className={styles.errorBody}>
        <main className={styles.card} role="alert">
          <h1 className={styles.title}>Something went wrong</h1>
          <p className={styles.message}>
            A critical error prevented this page from loading. Please try again or return home.
          </p>
          {error?.digest && (
            <p className={styles.digest}>Reference ID: {error.digest}</p>
          )}
          <div className={styles.actions}>
            <button type="button" onClick={() => reset()} className={styles.retryBtn}>
              Try again
            </button>
            {/* Intentional native full-document navigation because root layout/router failed */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a href="/" className={styles.homeLink}>
              Back to Home
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}

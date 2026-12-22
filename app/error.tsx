"use client";

import { useEffect } from "react";
import Link from "next/link";
import * as Sentry from "@sentry/nextjs";
import styles from "./error.module.css";

export default function ErrorBoundary({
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
      // Never throw while reporting inside an error boundary
    }
  }, [error]);

  return (
    <main className={styles.container} role="alert">
      <div className={styles.card}>
        <h1 className={styles.title}>Something went wrong</h1>
        <p className={styles.message}>
          We hit an unexpected problem loading this page. Please try again or return home.
        </p>
        {error?.digest && (
          <p className={styles.digest}>Reference ID: {error.digest}</p>
        )}
        <div className={styles.actions}>
          <button type="button" onClick={() => reset()} className={styles.primaryBtn}>
            Try again
          </button>
          <Link href="/" className={styles.secondaryLink}>
            Back to Home
          </Link>
        </div>
      </div>
    </main>
  );
}

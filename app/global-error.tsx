"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";
import Button from "@/components/ui/Button";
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
    } catch {}
  }, [error]);

  return (
    <html lang="en">
      <body className={styles.errorBody}>
        <h2>Something went wrong</h2>
        <Button type="button" variant="primary" size="md" onClick={() => reset()} className={styles.retryBtn}>
          Try again
        </Button>
      </body>
    </html>
  );
}

"use client";

import { useEffect, useRef } from "react";
import {
  subscribeAppSync,
  triggerAppSyncNow,
  type AppSyncListener,
} from "@/lib/sync/clientSyncCoordinator";

export function useAppSync(
  email: string | null | undefined,
  listener: AppSyncListener
): { syncNow: typeof triggerAppSyncNow } {
  const listenerRef = useRef<AppSyncListener>(listener);
  listenerRef.current = listener;

  useEffect(() => {
    if (!email) return;
    return subscribeAppSync(email, (payload, meta) => {
      listenerRef.current(payload, meta);
    });
  }, [email]);

  return { syncNow: triggerAppSyncNow };
}

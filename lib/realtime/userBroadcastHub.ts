import supabase from "@/lib/supabaseClient";

export type UserBroadcastEvent =
  | "notification"
  | "balance_update"
  | "profile_update"
  | "monetization_updated";

export type UserBroadcastMessage = {
  payload?: unknown;
  [key: string]: unknown;
};

export type UserBroadcastHandler = (msg: UserBroadcastMessage) => void;

const ALL_USER_BROADCAST_EVENTS: readonly UserBroadcastEvent[] = [
  "notification",
  "balance_update",
  "profile_update",
  "monetization_updated",
];

const REMOVE_CHANNEL_DEBOUNCE_MS = 100;

interface HubEntry {
  topic: string;
  channel: ReturnType<typeof supabase.channel>;
  listeners: Map<UserBroadcastEvent, Set<UserBroadcastHandler>>;
  totalCount: number;
  removeTimer: ReturnType<typeof setTimeout> | null;
  subscribed: boolean;
}

const activeHubs = new Map<string, HubEntry>();

export function buildUserBroadcastTopic(email: string): string {
  const emailLower = email.toLowerCase().trim();
  return `realtime:user:${emailLower.replace(/[^a-zA-Z0-9]/g, "_")}`;
}

function createHubEntry(topic: string): HubEntry {
  const listeners = new Map<UserBroadcastEvent, Set<UserBroadcastHandler>>();
  for (const evt of ALL_USER_BROADCAST_EVENTS) {
    listeners.set(evt, new Set());
  }

  let channel = supabase.channel(topic);
  for (const evt of ALL_USER_BROADCAST_EVENTS) {
    if (!channel || typeof channel.on !== "function") break;
    const next = channel.on("broadcast", { event: evt }, (msg: UserBroadcastMessage) => {
      const handlers = listeners.get(evt);
      if (!handlers || handlers.size === 0) return;
      for (const handler of Array.from(handlers)) {
        try {
          handler(msg);
        } catch (err) {
          console.error(`[userBroadcastHub] Handler error for "${evt}":`, err);
        }
      }
    });
    if (next) channel = next;
  }

  const entry: HubEntry = {
    topic,
    channel,
    listeners,
    totalCount: 0,
    removeTimer: null,
    subscribed: false,
  };

  if (channel && typeof channel.subscribe === "function") {
    const state = (channel as { state?: string }).state;
    // Supabase throws if `.subscribe()` is called more than once on the same channel instance.
    if (state !== "joined" && state !== "joining") {
      entry.subscribed = true;
      channel.subscribe();
    } else {
      entry.subscribed = true;
    }
  }

  activeHubs.set(topic, entry);
  return entry;
}

/**
 * Subscribe to a per-user Supabase Realtime broadcast event using a single
 * ref-counted channel instance per topic.
 *
 * Prevents `@supabase/supabase-js` v2 runtime errors:
 * "tried to subscribe multiple times. 'subscribe' can only be called a single time per channel instance"
 * when multiple hooks/components (`useDashboardSync`, `useViewerProfile`, `Monetize`)
 * or React 19 StrictMode double-mounts share the same `realtime:user:<email>` topic.
 */
export function subscribeUserBroadcast(
  email: string,
  event: UserBroadcastEvent,
  handler: UserBroadcastHandler
): () => void {
  const emailLower = (email || "").toLowerCase().trim();
  if (!emailLower) return () => {};

  const topic = buildUserBroadcastTopic(emailLower);
  let entry = activeHubs.get(topic);
  if (!entry) {
    entry = createHubEntry(topic);
  } else if (entry.removeTimer !== null) {
    clearTimeout(entry.removeTimer);
    entry.removeTimer = null;
  }

  let eventSet = entry.listeners.get(event);
  if (!eventSet) {
    eventSet = new Set();
    entry.listeners.set(event, eventSet);
  }
  if (!eventSet.has(handler)) {
    eventSet.add(handler);
    entry.totalCount += 1;
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;

    const current = activeHubs.get(topic);
    if (!current || current !== entry) return;

    const set = current.listeners.get(event);
    if (set?.delete(handler)) {
      current.totalCount = Math.max(0, current.totalCount - 1);
    }

    if (current.totalCount === 0 && current.removeTimer === null) {
      current.removeTimer = setTimeout(() => {
        const latest = activeHubs.get(topic);
        if (!latest || latest !== current || latest.totalCount > 0) return;
        activeHubs.delete(topic);
        latest.removeTimer = null;
        try {
          const maybePromise = supabase.removeChannel(latest.channel);
          if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === "function") {
            (maybePromise as Promise<unknown>).catch(() => {});
          }
        } catch {}
      }, REMOVE_CHANNEL_DEBOUNCE_MS);
    }
  };
}

/** Test-only cleanup helper to drop cached hub channels between isolated unit tests. */
export function resetUserBroadcastHubForTests(): void {
  for (const entry of activeHubs.values()) {
    if (entry.removeTimer !== null) {
      clearTimeout(entry.removeTimer);
      entry.removeTimer = null;
    }
  }
  activeHubs.clear();
}

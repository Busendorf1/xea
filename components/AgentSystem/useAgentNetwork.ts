"use client";

import { useState, useEffect, useCallback } from "react";
import type { AgentNetworkPayload } from "@/lib/agentSystem";

export type OptOutActionType =
  | "request"
  | "cancel_request"
  | "accept"
  | "reject"
  | "agent_request"
  | "agent_cancel"
  | "referee_accept"
  | "referee_reject"
  | "force";

export const EMPTY_NETWORK: AgentNetworkPayload = {
  isAgent: false,
  agentRegisteredAt: null,
  referralCode: "",
  totalAgentEarned: 0,
  invitesCount: 0,
  uplineAgentsCount: 0,
  mutualsCount: 0,
  pendingOptOutRequestsCount: 0,
  invites: [],
  uplineAgent: null,
  mutuals: [],
  nextCursor: null,
  hasMoreInvites: false,
};

export function formatCompactCount(count: number): string {
  if (!count || count < 1000) return String(count || 0);
  if (count >= 1_000_000) {
    const val = (count / 1_000_000).toFixed(1).replace(/\.0$/, "");
    return `${val}M`;
  }
  const val = (count / 1_000).toFixed(1).replace(/\.0$/, "");
  return `${val}K`;
}

let cachedEmailKey = "";
let cachedNetworkData: AgentNetworkPayload | null = null;
let cachedAt = 0;
let inflightFetch: Promise<AgentNetworkPayload | null> | null = null;
let mutationVersion = 0;
let activeMutationInFlight = false;
const CACHE_TTL_MS = 20000;

const VALID_REF_CODE_RE = /^[a-zA-Z0-9_.@-]{1,64}$/;

function getInviteDedupKey(item: any): string {
  return String(item?.inviteId || item?.id || item?.username || item?.refereeKey || "").trim();
}

function readPendingRefCode(): string {
  if (typeof window === "undefined") return "";
  try {
    return localStorage.getItem("paayh_ref_code")?.trim() || "";
  } catch {
    return "";
  }
}

export function clearPendingRefAttribution(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem("paayh_ref_code");
  } catch {}
  try {
    if (typeof document !== "undefined") {
      const secureFlag = window.location?.protocol === "https:" ? "; Secure" : "";
      document.cookie = `paayh_ref_code=; path=/; max-age=0; SameSite=Lax${secureFlag}`;
    }
  } catch {}
}

export function clearAgentNetworkCache(): void {
  cachedEmailKey = "";
  cachedNetworkData = null;
  cachedAt = 0;
  inflightFetch = null;
  activeMutationInFlight = false;
  mutationVersion += 1;
}

export function useAgentNetwork(userEmail?: string | null) {
  const normalizedEmail = String(userEmail || "").toLowerCase().trim();
  if (normalizedEmail && cachedEmailKey && cachedEmailKey !== normalizedEmail) {
    cachedNetworkData = null;
    cachedAt = 0;
    inflightFetch = null;
    mutationVersion += 1;
  }
  if (normalizedEmail) {
    cachedEmailKey = normalizedEmail;
  }

  const [data, setData] = useState<AgentNetworkPayload>(() => cachedNetworkData || EMPTY_NETWORK);
  const [loading, setLoading] = useState<boolean>(() => !cachedNetworkData);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [actionLoading, setActionLoading] = useState<boolean>(false);
  const [activeActionKey, setActiveActionKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const broadcastUpdate = useCallback(
    (nextData: AgentNetworkPayload) => {
      const list = Array.isArray(nextData.invites) ? nextData.invites : [];
      const hasMore = Boolean(nextData.hasMoreInvites || nextData.nextCursor);
      const serverCount = Number(nextData.invitesCount) || 0;
      const normalized: AgentNetworkPayload = {
        ...nextData,
        invites: list,
        invitesCount: hasMore ? Math.max(list.length, serverCount) : list.length,
      };
      if (normalizedEmail) {
        cachedEmailKey = normalizedEmail;
      }
      cachedNetworkData = normalized;
      cachedAt = Date.now();
      setData(normalized);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("paayh:agent_network_loaded", { detail: normalized }));
      }
    },
    [normalizedEmail]
  );

  const refreshNetwork = useCallback(
    async (force = false) => {
      const now = Date.now();
      const hasPendingRef = Boolean(readPendingRefCode());

      if (!force && !hasPendingRef && cachedNetworkData && now - cachedAt < CACHE_TTL_MS) {
        setData(cachedNetworkData);
        setLoading(false);
        return;
      }

      if (inflightFetch && !force) {
        const sharedVersion = mutationVersion;
        const shared = await inflightFetch;
        if (shared && sharedVersion === mutationVersion) setData(shared);
        setLoading(false);
        return;
      }

      const requestVersion = mutationVersion;
      const fetchTask = (async () => {
        const normalizeAndBroadcast = (json: any): AgentNetworkPayload | null => {
          if (requestVersion !== mutationVersion) {
            return null;
          }
          const list = Array.isArray(json.invites) ? json.invites : [];
          const prevInvites = cachedNetworkData?.invites || [];
          let mergedInvites = list;
          let nextCursorVal = json.nextCursor ?? null;
          let hasMoreVal = Boolean(json.hasMoreInvites);

          // Preserve extra pages already loaded ONLY if user paginated beyond page 1 (cursor present)
          if (prevInvites.length > list.length && Boolean(cachedNetworkData?.nextCursor)) {
            const seenKeys = new Set(list.map((i: any) => getInviteDedupKey(i)));
            const tail = prevInvites.filter((i) => !seenKeys.has(getInviteDedupKey(i)));
            if (tail.length > 0) {
              mergedInvites = [...list, ...tail];
              nextCursorVal = cachedNetworkData!.nextCursor;
              hasMoreVal = Boolean(cachedNetworkData!.hasMoreInvites);
            }
          }

          const normalized: AgentNetworkPayload = {
            ...json,
            invites: mergedInvites,
            nextCursor: nextCursorVal,
            hasMoreInvites: hasMoreVal,
            invitesCount: hasMoreVal
              ? Math.max(mergedInvites.length, Number(json.invitesCount) || 0)
              : mergedInvites.length,
          };
          broadcastUpdate(normalized);
          return normalized;
        };

        try {
          if (typeof window !== "undefined") {
            const storedRef = readPendingRefCode();
            if (storedRef) {
              if (!VALID_REF_CODE_RE.test(storedRef)) {
                clearPendingRefAttribution();
              } else {
                const bindRes = await fetch("/api/agent", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  cache: "no-store",
                  body: JSON.stringify({ action: "bind", referralCode: storedRef }),
                });
                const bindJson = await bindRes.json().catch(() => ({}));
                if (bindRes.ok && bindJson?.success) {
                  clearPendingRefAttribution();
                  return normalizeAndBroadcast(bindJson);
                }
                const isTerminalRejection =
                  (bindRes.status === 400 || bindRes.status === 409 || bindRes.status === 422) &&
                  bindJson?.retryable !== true;
                if (isTerminalRejection) {
                  clearPendingRefAttribution();
                } else {
                  // Transient error (401/403/404/405/408/429/5xx/retryable): preserve attribution for retry
                  return null;
                }
              }
            }
          }

          const params = new URLSearchParams();
          if (force) params.set("fresh", "1");
          const qs = params.toString();
          const url = qs ? `/api/agent?${qs}` : "/api/agent";
          const res = await fetch(url, { cache: "no-store" });
          if (res.ok) {
            const json = await res.json();
            if (json && json.success) {
              return normalizeAndBroadcast(json);
            }
          }
        } catch {}
        return null;
      })();

      inflightFetch = fetchTask;
      try {
        await fetchTask;
      } finally {
        if (inflightFetch === fetchTask) {
          inflightFetch = null;
        }
        setLoading(false);
      }
    },
    [broadcastUpdate]
  );

  const loadMoreInvites = useCallback(async () => {
    const cursor = cachedNetworkData?.nextCursor || data.nextCursor;
    if (!cursor || loadingMore) return;
    const requestVersion = mutationVersion;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams();
      params.set("cursor", cursor);
      params.set("limit", "50");
      const res = await fetch(`/api/agent?${params.toString()}`, { cache: "no-store" });
      if (res.ok) {
        const json = await res.json();
        if (json && json.success && requestVersion === mutationVersion) {
          const nextPage = Array.isArray(json.invites) ? json.invites : [];
          const base = cachedNetworkData || data;
          const seen = new Set(base.invites.map((i) => getInviteDedupKey(i)));
          const appended = [...base.invites, ...nextPage.filter((i: any) => !seen.has(getInviteDedupKey(i)))];
          const hasMore = Boolean(json.hasMoreInvites && json.nextCursor);
          const merged: AgentNetworkPayload = {
            ...base,
            invites: appended,
            invitesCount: hasMore
              ? Math.max(appended.length, Number(json.invitesCount) || base.invitesCount)
              : appended.length,
            nextCursor: json.nextCursor ?? null,
            hasMoreInvites: hasMore,
          };
          broadcastUpdate(merged);
        }
      }
    } catch {
      // Keep current page intact on transient network failure
    } finally {
      setLoadingMore(false);
    }
  }, [broadcastUpdate, data, loadingMore]);

  useEffect(() => {
    if (normalizedEmail && !cachedNetworkData) {
      setData(EMPTY_NETWORK);
      setLoading(true);
    }

    refreshNetwork(false);

    const handleSync = (e: Event) => {
      const custom = e as CustomEvent<AgentNetworkPayload>;
      if (custom.detail && typeof custom.detail.invitesCount === "number") {
        cachedNetworkData = custom.detail;
        cachedAt = Date.now();
        setData(custom.detail);
        setLoading(false);
      }
    };

    window.addEventListener("paayh:agent_network_loaded", handleSync);
    return () => {
      window.removeEventListener("paayh:agent_network_loaded", handleSync);
    };
  }, [normalizedEmail, refreshNetwork]);

  const registerAgent = async () => {
    if (activeMutationInFlight) return;
    activeMutationInFlight = true;
    setActionLoading(true);
    setActiveActionKey("register");
    setFeedback(null);

    try {
      const res = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "register" }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success) {
        if (json.isAgent === true) {
          mutationVersion += 1;
          inflightFetch = null;
          broadcastUpdate(json);
          setFeedback("Agent status active.");
        } else {
          setFeedback("Could not confirm agent activation. Please try again.");
          void refreshNetwork(true);
        }
      } else {
        setFeedback(
          res.status >= 500
            ? "Something went wrong, please try again."
            : json.error || "Could not register."
        );
      }
    } catch {
      setFeedback("Something went wrong, please try again.");
    } finally {
      activeMutationInFlight = false;
      setActionLoading(false);
      setActiveActionKey(null);
    }
  };

  const triggerOptOutAction = async (optOutAction: OptOutActionType, refereeEmail?: string) => {
    if (activeMutationInFlight) return;
    activeMutationInFlight = true;
    const cleanRef = (refereeEmail || "").toLowerCase().trim();
    const actionKey = cleanRef ? `${optOutAction}:${cleanRef}` : optOutAction;
    setActionLoading(true);
    setActiveActionKey(actionKey);
    setFeedback(null);

    try {
      const res = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "opt_out",
          optOutAction,
          refereeEmail: cleanRef || undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success) {
        if (optOutAction === "force" && json.isAgent === true) {
          setFeedback("Could not confirm opt-out. Please try again.");
          void refreshNetwork(true);
        } else {
          mutationVersion += 1;
          inflightFetch = null;
          broadcastUpdate(json);
          setFeedback(json.message || "Updated.");
        }
      } else {
        setFeedback(
          res.status >= 500
            ? "Something went wrong, please try again."
            : json.error || "Action failed."
        );
      }
    } catch {
      setFeedback("Something went wrong, please try again.");
    } finally {
      activeMutationInFlight = false;
      setActionLoading(false);
      setActiveActionKey(null);
    }
  };

  return {
    data,
    loading,
    loadingMore,
    actionLoading,
    activeActionKey,
    feedback,
    setFeedback,
    refreshNetwork,
    loadMoreInvites,
    registerAgent,
    triggerOptOutAction,
  };
}

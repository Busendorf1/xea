export type BackgroundVariant = "dots" | "badges" | "both" | "none";

export interface DialogueMessage {
  id: string;
  sender: "ai" | "user";
  text: string;
  referralLink?: {
    label: string;
    url: string;
  };
}

export interface PendingAuth {
  type: "google" | "apple" | "general";
  href: string;
}

export interface StoredConciergeSession {
  v: number;
  currentNodeId: string;
  history: DialogueMessage[];
  visitedNodeIds: string[];
  stepCount: number;
  updatedAt: number;
}

export const MODAL_STORAGE_KEY = "paayh_modal_concierge_session_v1";

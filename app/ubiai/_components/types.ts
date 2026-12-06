import type { PageState, PresentationStep } from "../gameData";

export interface ChatMessage {
  id: string;
  kind: "user" | "ai";
  text: string;
  tools?: PresentationStep[];
  phrase?: string;
}

export interface StoredGame {
  v: number;
  currentSceneID: string;
  history: ChatMessage[];
  pageState: PageState;
  turn: number;
}

export const STORAGE_KEY = "ubiai_game_session_v1";

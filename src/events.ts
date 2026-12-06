import type { ChatEntry } from "./format";

// Lightweight in-memory channel between the graph-writing code (chat.ts) and
// the panel. The graph remains the source of truth: events only carry the
// live updates that have just been written to it.

export type AssistantEvent =
  | { type: "session"; page: string | null }
  | { type: "message"; page: string; entry: ChatEntry }
  | { type: "stream"; page: string; uuid: string; text: string }
  | { type: "stream-final"; page: string; entry: ChatEntry }
  | { type: "history-changed"; page: string | null };

type Listener = (event: AssistantEvent) => void;

const listeners = new Set<Listener>();

export function emitAssistantEvent(event: AssistantEvent): void {
  listeners.forEach((listener) => {
    try {
      listener(event);
    } catch (err) {
      console.warn("[ai-assistant] event listener failed:", err);
    }
  });
}

export function onAssistantEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

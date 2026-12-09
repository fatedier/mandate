import type { AgentMessage, AgentStore } from "../agent/agent-store.js";
import { isModelOnlySource, isPageNoteSource } from "../../../shared/agent-message-types.js";

/** A row as dialogue for the voice conversation, or null: rows only the
 *  model reads (runtime context and the like, notes about the personal agent's
 *  page) are never dialogue. */
export function voiceDialogueItem(message: AgentMessage): { role: "user" | "assistant"; text: string } | null {
  if (isModelOnlySource(message.source) || isPageNoteSource(message.source)) return null;
  if (message.role === "user" && message.content.type === "text") {
    const text = message.content.text?.trim();
    return text ? { role: "user", text } : null;
  }
  if (message.role === "assistant" && message.content.type === "assistant") {
    const text = message.content.text?.trim();
    return text ? { role: "assistant", text } : null;
  }
  return null;
}

/** The thread's last `n` lines of spoken and typed dialogue, newest last,
 *  read from the newest back. */
export function collectVoicePreloadItems(
  agentStore: Pick<AgentStore, "forEachNewestFirst">,
  threadId: string,
  n: number
): { role: "user" | "assistant"; text: string }[] {
  const items: { role: "user" | "assistant"; text: string }[] = [];
  if (n <= 0) return items;
  agentStore.forEachNewestFirst(threadId, (message) => {
    const item = voiceDialogueItem(message);
    if (item) items.push(item);
    return items.length < n;
  }, { roles: ["user", "assistant"] });
  return items.reverse();
}

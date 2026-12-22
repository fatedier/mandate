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

/** Automatic voice call preload budget: keeps Layer 2 context rich on short
 *  chats without letting long pasted reports blow up prompt latency. */
export const DEFAULT_VOICE_PRELOAD_MAX_CHARS = 16_000;
export const DEFAULT_VOICE_PRELOAD_MAX_ITEMS = 60;

export interface VoicePreloadBudget {
  maxChars?: number;
  maxItems?: number;
}

/** Collects the newest spoken/typed dialogue from `threadId` that fits within
 *  the character and item budgets, returned oldest-first. If the single newest
 *  message exceeds `maxChars`, its tail is kept so concluding instructions or
 *  questions survive. */
export function collectVoicePreloadItems(
  agentStore: Pick<AgentStore, "forEachNewestFirst">,
  threadId: string,
  budget: VoicePreloadBudget = {}
): { role: "user" | "assistant"; text: string }[] {
  const maxChars = budget.maxChars ?? DEFAULT_VOICE_PRELOAD_MAX_CHARS;
  const maxItems = budget.maxItems ?? DEFAULT_VOICE_PRELOAD_MAX_ITEMS;
  const items: { role: "user" | "assistant"; text: string }[] = [];
  if (maxChars <= 0 || maxItems <= 0) return items;
  let usedChars = 0;
  agentStore.forEachNewestFirst(threadId, (message) => {
    const item = voiceDialogueItem(message);
    if (!item) return true;
    const len = item.text.length;
    if (items.length === 0 && len > maxChars) {
      const text = maxChars > 1 ? `…${item.text.slice(-(maxChars - 1))}` : item.text.slice(-maxChars);
      items.push({ role: item.role, text });
      return false;
    }
    if (usedChars + len > maxChars) return false;
    items.push(item);
    usedChars += len;
    return items.length < maxItems && usedChars < maxChars;
  }, { roles: ["user", "assistant"] });
  return items.reverse();
}

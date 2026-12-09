import type { AgentMessageContent } from "./agent-message-types.js";

/** What a message to a worker says of the questions its plan asked when it
 *  arrived: it answered them, and they left the plan with it
 *  (clear-worker-questions.ts). The worker reads which, and the page keeps
 *  such a message as it keeps a picked answer. */
const QUESTIONS_CLEARED_KEY = "questionsCleared";

export function questionsClearedMetadata(questions: readonly string[]): Record<string, unknown> {
  return { [QUESTIONS_CLEARED_KEY]: [...questions] };
}

/** The questions a message cleared, as it was written with them. */
export function questionsClearedOf(content: AgentMessageContent): string[] {
  if (content.type !== "text") return [];
  const raw = content.metadata?.[QUESTIONS_CLEARED_KEY];
  return Array.isArray(raw) ? raw.filter((q): q is string => typeof q === "string" && q.trim() !== "") : [];
}

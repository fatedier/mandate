import type { ThreadDot } from "./thread-dot.js";

/** Every word Mandate shows or says for a status, in one place: the sidebar's
 *  mark, Home's rows, the badges, Personal agent's page and context, and voice
 *  all read these. */

/** What waits on the user: a thread whose own turn failed or stopped, a
 *  question for them, or a stopped thread whose latest reply leaves them a
 *  decision or a result to read. */
export type WaitingKind = "failed" | "stopped" | "input" | "decision" | "result";

export const WAITING_WORD: Record<WaitingKind, string> = {
  failed: "Failed",
  stopped: "Stopped",
  input: "Needs you",
  decision: "Decision needed",
  result: "Result to read"
};

/** What Home says of a thread or worker the tool-call review held back again
 *  and again (HELD_STREAK_MARK times or more in a row). */
export function heldBackText(held: { times: number; reason: string }): string {
  return `Held back ${held.times} times in a row by the tool-call review. Last: ${held.reason}`;
}

/** One order everywhere: what broke, then questions, then decisions, then
 *  results. */
export const WAITING_ORDER: Record<WaitingKind, number> = { failed: 0, stopped: 0, input: 1, decision: 2, result: 3 };

/** A thread's mark, read out ("state: …"). */
export const DOT_ARIA: Record<ThreadDot, string> = {
  failed: "failed or stopped",
  needs_you: "needs you",
  decision: "decision needed",
  result: "result to read",
  working: "working",
  watching: "watching",
  idle: "idle"
};

/** A thread's state as the personal agent reads it (its runtime context and
 *  list_threads): the sidebar's, with a stop told apart from a failure. */
export const CONTEXT_WORD: Record<ThreadDot | "stopped", string> = {
  failed: "failed",
  stopped: "stopped",
  needs_you: "needs you",
  decision: "decision needed",
  result: "result to read",
  working: "working",
  watching: "watching",
  idle: "idle"
};

/** The sidebar's order: what needs action (failed or needs you) first, then the
 *  rest by newest activity. Reading a thread clears its `decision`/`result`
 *  mark without changing its rank, so clicking a thread never makes it jump
 *  down the list. */
export const SIDEBAR_RANK: Record<ThreadDot, number> = {
  failed: 0, needs_you: 0, decision: 1, result: 1, working: 1, watching: 1, idle: 1
};

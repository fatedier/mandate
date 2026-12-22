import { unwrapDeferredToolCall } from "../../../shared/deferred-tools.js";

/** Count thresholds at which the personal agent receives a gentle, non-blocking
 *  reminder during a single wake to wrap up or delegate deeper exploration. */
export const PERSONAL_LOOKUP_NUDGE_THRESHOLDS: readonly number[] = [15, 30];

/** Exploratory lookup tools that read or fetch external/local information
 *  rather than coordinating threads, tasks, notes, or user-facing deliverables. */
const PERSONAL_LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "bash",
  "read",
  "mcp",
  "web_search",
  "web_fetch",
  "chat_history"
]);

export function isPersonalLookupTool(call: { toolName: string; args: unknown }): boolean {
  const effective = unwrapDeferredToolCall(call);
  return PERSONAL_LOOKUP_TOOLS.has(effective.toolName);
}

export function personalLookupNudgeText(count: number, stage: 1 | 2): string {
  if (stage === 1) {
    return (
      `[Mandate] This personal-chat turn has made ${count} lookup/tool calls, and the user waits until this turn finishes. ` +
      "If you have enough to answer, wrap up now; if deeper multi-step work is needed, hand it off to a thread or a subagent and reply concisely."
    );
  }
  return (
    `[Mandate] This turn is still running after ${count} lookup/tool calls. ` +
    "Avoid further open-ended exploration unless essential — share what you found so far or delegate the rest to a thread or subagent so the conversation stays responsive."
  );
}

/** Per-wake counter for personal-chat exploratory tool calls. Never blocks or
 *  fails a call; returns a one-shot soft reminder when each threshold is hit. */
export class PersonalLookupNudgeTracker {
  private count = 0;
  private nextStage = 0;
  private readonly thresholds: readonly number[];

  constructor(thresholds: readonly number[] = PERSONAL_LOOKUP_NUDGE_THRESHOLDS) {
    this.thresholds = thresholds;
  }

  get lookupCount(): number {
    return this.count;
  }

  record(call: { toolName: string; args: unknown }): string | null {
    if (!isPersonalLookupTool(call)) return null;
    this.count++;
    if (this.nextStage < this.thresholds.length && this.count >= this.thresholds[this.nextStage]!) {
      const stage: 1 | 2 = this.nextStage === 0 ? 1 : 2;
      this.nextStage++;
      return personalLookupNudgeText(this.count, stage);
    }
    return null;
  }
}

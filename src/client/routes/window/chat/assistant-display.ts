import type { AgentMessage } from "@/store/agent-chat";
import { askedBy, withdrawnBy } from "./ask-lines";
import { canvasReferenceFromResult, isCanvasReferenceCall, type CanvasReference } from "./canvas-reference";
import type { ToolCallSpec, ToolResultSpec, ToolRunRow } from "./tool-run-summary";
import { secretAskedOf } from "@shared/secrets";
import { startedTask } from "./subagent-lines";
import { drawnAsHandoffCard, handoffsCalledBy } from "@/routes/personal/handoff-tools";

/** A duty thread's word for "nothing for the personal agent" (duty-reports.ts). */
export const NO_REPORT = "NO_REPORT";

export interface AssistantDisplayInput {
  message: AgentMessage;
  runTail?: readonly AgentMessage[];
  toolResultsByCallId: ReadonlyMap<string, ToolResultSpec>;
  activeToolCallId?: string | null;
  closing?: string;
  callsShownElsewhere?: ReadonlySet<string>;
  dutyMark?: { outcome: "sent" | "no_report"; to: string };
}

function collectCanvasReferences(rows: readonly ToolRunRow[]): CanvasReference[] {
  const byId = new Map<string, CanvasReference>();
  for (const { call, result } of rows) {
    if (!isCanvasReferenceCall(call)) continue;
    if (!result || result.isError) continue;
    const canvas = canvasReferenceFromResult(result.result);
    if (canvas) byId.set(canvas.canvasId, canvas);
  }
  return [...byId.values()];
}

export function prepareAssistantDisplay({
  message,
  runTail,
  toolResultsByCallId,
  activeToolCallId,
  closing,
  callsShownElsewhere,
  dutyMark
}: AssistantDisplayInput) {
  if (message.content.type !== "assistant") return null;
  // A reply kept back says so in its mark: the bare word is not drawn too.
  const text = dutyMark?.outcome === "no_report" && message.content.text?.trim() === NO_REPORT ? "" : message.content.text;
  const toolCallRows: ToolRunRow[] = [];
  for (const step of [message, ...(runTail ?? [])]) {
    if (step.content.type !== "assistant") continue;
    // Tools in one step run in series and nothing on the wire records when any
    // of them began — a tool message's `createdAt` is when it came back. So a
    // call's start is the completion before it: the step's own message for the
    // first, the previous result for every one after. Passing the message's
    // time to all of them, which is what this used to do, made each duration
    // the sum of every call up to that point; many calls are not the first
    // in their step.
    //
    // A gap breaks the chain on purpose. If a result never arrived, the call
    // after it has no known start, and `undefined` travels down the rest of the
    // step rather than a start we would be inventing.
    let nextToolStartedAt: string | undefined = step.createdAt;
    for (const call of (step.content.toolCalls ?? []) as ToolCallSpec[]) {
      const result = toolResultsByCallId.get(call.toolCallId) ?? null;
      const startedAt = nextToolStartedAt;
      nextToolStartedAt = result?.createdAt;
      toolCallRows.push({
        call,
        result,
        isRunning: activeToolCallId === call.toolCallId && !result,
        startedAt
      });
    }
  }
  const canvasReferences = collectCanvasReferences(toolCallRows);
  // What the personal agent sent reads as a card, not as a tool line, under
  // the run that sent it (a step that sent one ends its run: groupToolRuns);
  // a refused call keeps its line.
  const handoffs = handoffsCalledBy([message, ...(runTail ?? [])], toolResultsByCallId);
  const handoffIds = new Set(handoffs.map((h) => h.id));
  // A question that went through is a line of its own, where it was asked;
  // one refused, or still on its way, keeps its line in the run.
  const asked = toolCallRows.flatMap((row) => {
    const question = askedBy(row.call, row.result);
    return question ? [{ callId: row.call.toolCallId, question }] : [];
  });
  const askCalls = new Set(asked.map((ask) => ask.callId));
  // Taking back a question this row asked is said by that question's line
  // (it reads "withdrawn"); in a later row the withdrawal is what its turn did.
  const askedHere = new Set(asked.map((ask) => ask.question.id));
  const saidByItsLine = (row: ToolRunRow) => {
    const questionId = withdrawnBy(row.call, row.result);
    return questionId !== null && askedHere.has(questionId);
  };
  // A background task that started (a subagent, a command in the background)
  // is a line out of its run, where it started, keyed by the task its call
  // returned (StartedTaskLines); one refused, or still on its way, keeps its
  // line in the run.
  const subagents = toolCallRows.flatMap((row) => {
    const started = startedTask(row.call, row.result);
    return started ? [{ callId: row.call.toolCallId, ...started }] : [];
  });
  const subagentCalls = new Set(subagents.map((subagent) => subagent.callId));
  // A secret asked for, as a question is: a line of its own once the ask went through.
  const secretAsks = toolCallRows.flatMap((row) => {
    const request = row.result ? secretAskedOf({ type: "tool_result", toolCallId: row.call.toolCallId, toolName: row.call.toolName, result: row.result.result, isError: row.result.isError }, row.result.createdAt ?? "") : null;
    return request ? [{ callId: row.call.toolCallId, request }] : [];
  });
  const secretCalls = new Set(secretAsks.map((ask) => ask.callId));
  const runRows = toolCallRows.filter((row) =>
    !callsShownElsewhere?.has(row.call.toolCallId) && !askCalls.has(row.call.toolCallId) && !saidByItsLine(row) &&
    !subagentCalls.has(row.call.toolCallId) && !secretCalls.has(row.call.toolCallId) && !drawnAsHandoffCard(row.call, row.result, handoffIds));
  // A wake that produced no text and called no tools has nothing to say; the
  // provenance row above it (rendered by the list) is the whole record. This
  // is what used to leave a bare timestamp row under every no-op sweep.
  if (!text?.trim() && runRows.length === 0 && canvasReferences.length === 0 && handoffs.length === 0 && asked.length === 0 && secretAsks.length === 0 && subagents.length === 0 && !closing && !dutyMark) {
    return null;
  }
  return { text, canvasReferences, handoffs, asked, subagents, secretAsks, runRows };
}

/** Whether AssistantMessage renders visible content without running full tool-run
 *  assembly on every render. Any tool call outside `callsShownElsewhere` renders
 *  at least one visible line (run row, ask, handoff, subagent, or secret ask).
 *  Only the rare case where every call is in `callsShownElsewhere` falls back to
 *  `prepareAssistantDisplay`. */
export function assistantMessageDraws(input: AssistantDisplayInput): boolean {
  if (input.message.content.type !== "assistant") return false;
  if (input.closing || input.dutyMark) return true;
  if (input.message.content.text?.trim()) return true;
  let hadCalls = false;
  const checkStep = (step: AgentMessage): boolean => {
    if (step.content.type !== "assistant") return false;
    for (const call of (step.content.toolCalls ?? []) as ToolCallSpec[]) {
      hadCalls = true;
      if (!input.callsShownElsewhere?.has(call.toolCallId)) return true;
    }
    return false;
  };
  if (checkStep(input.message)) return true;
  if (input.runTail) {
    for (const step of input.runTail) {
      if (checkStep(step)) return true;
    }
  }
  if (!hadCalls) return false;
  return prepareAssistantDisplay(input) !== null;
}

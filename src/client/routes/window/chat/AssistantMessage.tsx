import { memo } from "react";
import { CheckCircle2, CircleSlash, Send } from "lucide-react";
import type { AgentMessage } from "@/store/agent-chat";
import { AskLine } from "./AskLine";
import { askedBy, askOpenKey, askState, type QuestionMarks } from "./ask-lines";
import { CanvasReferenceLink } from "./CanvasReferenceLink";
import { MarkdownView } from "@/components/MarkdownView";
import { ToolRun } from "./ToolRun";
import { runFailedKey, runOpenKey, type ToolCallSpec, type ToolResultSpec } from "./tool-run-summary";
import { VoiceMarkerHeader } from "./VoiceMarkerHeader";
import { StartedTaskLines } from "./SubagentLine";
import { endedOpenKey, peekOpenKey } from "./subagent-lines";
import { SecretAskLine } from "./SecretAskLine";
import { secretAskedOf, type SecretRequestState } from "@shared/secrets";
import { HandoffCard } from "@/routes/personal/HandoffCard";
import { cn } from "@/lib/utils";
import { NO_REPORT, prepareAssistantDisplay } from "./assistant-display";

interface AssistantMessageProps {
  message: AgentMessage;
  /** Later steps of the same wake that only called tools. Their calls join
   *  this message's in one run, so a stretch of tool work between two things
   *  the agent said reads as one line rather than one per step. */
  runTail?: AgentMessage[];
  toolResultsByCallId: Map<string, ToolResultSpec>;
  activeToolCallId: string | null;
  /** The running turn is on this row's run (liveRunRow): its line names the
   *  latest call. */
  liveRun?: boolean;
  expandedToolIds?: Set<string>;
  onToolExpandedChange?: (toolCallId: string, expanded: boolean) => void;
  /** The sentence this row's turn closed with, when the turn said nothing
   *  else and this is its last row (turnEndings): drawn as its last line. */
  closing?: string;
  /** Calls drawn as some turn's closing sentence: they leave their runs,
   *  whichever row holds them. */
  callsShownElsewhere?: ReadonlySet<string>;
  /** How the conversation's questions stand, for the lines of the ones this
   *  row asked. Absent, they read as answered. */
  questions?: QuestionMarks;
  /** How the conversation's secret requests stand, by request id. Absent
   *  or not listed, one reads as open. */
  secretStates?: ReadonlyMap<string, SecretRequestState>;
  /** When true, prefix the message with a small mic icon (voice provenance). */
  voiceMarker?: boolean;
  /** When true, render as in-progress / ephemeral (reduced opacity, pulsing dot). */
  ephemeral?: boolean;
  /** A duty thread's reply: whether it went to the personal agent as the report
   *  ("sent"), or was kept back with NO_REPORT; `to` names who. */
  dutyMark?: { outcome: "sent" | "no_report"; to: string };
}

function sameRunTail(a?: readonly AgentMessage[], b?: readonly AgentMessage[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameToolResult(a: ToolResultSpec | undefined, b: ToolResultSpec | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.result === b.result && a.isError === b.isError && a.error === b.error && a.createdAt === b.createdAt;
}

function sameExpandedKey(a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined, key: string): boolean {
  return (a?.has(key) ?? false) === (b?.has(key) ?? false);
}

/** Compares only the slices of global transcript maps/sets (`toolResultsByCallId`,
 *  `expandedToolIds`, `activeToolCallId`, `callsShownElsewhere`, `questions`,
 *  `secretStates`) that belong to this row's own tool calls so historical
 *  assistant replies skip re-rendering when later turns arrive or other folds toggle. */
function areAssistantPropsEqual(prev: AssistantMessageProps, next: AssistantMessageProps): boolean {
  if (
    prev.message !== next.message ||
    !sameRunTail(prev.runTail, next.runTail) ||
    prev.liveRun !== next.liveRun ||
    prev.onToolExpandedChange !== next.onToolExpandedChange ||
    prev.closing !== next.closing ||
    prev.voiceMarker !== next.voiceMarker ||
    prev.ephemeral !== next.ephemeral ||
    prev.dutyMark?.outcome !== next.dutyMark?.outcome ||
    prev.dutyMark?.to !== next.dutyMark?.to ||
    (prev.expandedToolIds === undefined) !== (next.expandedToolIds === undefined)
  ) {
    return false;
  }

  const steps = next.runTail && next.runTail.length > 0 ? [next.message, ...next.runTail] : [next.message];
  for (const step of steps) {
    if (step.content.type !== "assistant") continue;
    const calls = step.content.toolCalls as ToolCallSpec[] | undefined;
    if (!calls || calls.length === 0) continue;
    for (const call of calls) {
      const id = call.toolCallId;
      if ((prev.activeToolCallId === id) !== (next.activeToolCallId === id)) return false;
      if ((prev.callsShownElsewhere?.has(id) ?? false) !== (next.callsShownElsewhere?.has(id) ?? false)) return false;
      const prevRes = prev.toolResultsByCallId.get(id);
      const nextRes = next.toolResultsByCallId.get(id);
      if (!sameToolResult(prevRes, nextRes)) return false;
      if (prev.expandedToolIds !== next.expandedToolIds) {
        if (
          !sameExpandedKey(prev.expandedToolIds, next.expandedToolIds, id) ||
          !sameExpandedKey(prev.expandedToolIds, next.expandedToolIds, runOpenKey(id)) ||
          !sameExpandedKey(prev.expandedToolIds, next.expandedToolIds, runFailedKey(id)) ||
          !sameExpandedKey(prev.expandedToolIds, next.expandedToolIds, peekOpenKey(id)) ||
          !sameExpandedKey(prev.expandedToolIds, next.expandedToolIds, endedOpenKey(id))
        ) {
          return false;
        }
      }
      const question = askedBy(call, nextRes ?? null);
      if (question) {
        if (
          askState(question.id, prev.questions) !== askState(question.id, next.questions) ||
          prev.questions?.answers?.get(question.id) !== next.questions?.answers?.get(question.id) ||
          !sameExpandedKey(prev.expandedToolIds, next.expandedToolIds, askOpenKey(question.id))
        ) {
          return false;
        }
      }
      if (nextRes) {
        const secret = secretAskedOf(
          { type: "tool_result", toolCallId: id, toolName: call.toolName, result: nextRes.result, isError: nextRes.isError },
          nextRes.createdAt ?? ""
        );
        if (secret && (prev.secretStates?.get(secret.requestId) ?? "open") !== (next.secretStates?.get(secret.requestId) ?? "open")) {
          return false;
        }
      }
    }
  }
  return true;
}

export const AssistantMessage = memo(function AssistantMessage({
  message,
  runTail,
  toolResultsByCallId,
  activeToolCallId,
  liveRun,
  expandedToolIds,
  onToolExpandedChange,
  closing,
  callsShownElsewhere,
  questions,
  secretStates,
  voiceMarker,
  ephemeral,
  dutyMark
}: AssistantMessageProps) {
  const view = prepareAssistantDisplay({
    message,
    runTail,
    toolResultsByCallId,
    activeToolCallId,
    closing,
    callsShownElsewhere,
    dutyMark
  });
  if (!view || message.content.type !== "assistant") return null;
  const { text, canvasReferences, handoffs, asked, subagents, secretAsks, runRows } = view;
  // No clock on the row: the transcript's dividers show the time where the
  // chat paused or a day began; the row's own is its frame's (RowFrame).
  return (
    <div className={cn("flex flex-col gap-1.5 text-sm leading-[1.6]", ephemeral && "opacity-70")}>
      {voiceMarker && (
        <div className="flex items-center gap-2 text-2xs text-faint">
          <VoiceMarkerHeader ephemeral={ephemeral} />
        </div>
      )}
      {text && (message.content.spokenUpdate ? (
        // Voice told the user something Mandate reported.
        <div data-slot="spoken-update" className="border-l-2 border-live pl-2.5">
          <span className="block text-2xs font-semibold text-live">Spoken update</span>
          <MarkdownView text={text} chatProse />
        </div>
      ) : <MarkdownView text={text} chatProse />)}
      {/* Above the run: its line stays last, next to what the turn is doing now. */}
      {subagents.length > 0 && (
        <StartedTaskLines threadId={message.threadId} lines={subagents} expandedIds={expandedToolIds} onExpandedChange={onToolExpandedChange} />
      )}
      {runRows.length > 0 && (
        <ToolRun
          rows={runRows}
          live={liveRun}
          expandedIds={expandedToolIds}
          onExpandedChange={onToolExpandedChange}
        />
      )}
      {canvasReferences.length > 0 && (
        <div className="flex flex-col gap-1">
          {canvasReferences.map((canvas) => (
            <CanvasReferenceLink key={canvas.canvasId} title={canvas.title} path={canvas.path} />
          ))}
        </div>
      )}
      {handoffs.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {handoffs.map((h) => (
            <HandoffCard key={h.id} handoffId={h.id} fallback={h.dto} taskId={h.taskId} />
          ))}
        </div>
      )}
      {asked.map(({ callId, question }) => (
        <AskLine
          key={callId}
          questionId={question.id}
          question={question.question}
          state={askState(question.id, questions)}
          options={question.options}
          answer={questions?.answers?.get(question.id) ?? null}
          {...(onToolExpandedChange
            ? { expanded: expandedToolIds?.has(askOpenKey(question.id)) ?? false, onExpandedChange: (open: boolean) => onToolExpandedChange(askOpenKey(question.id), open) }
            : {})}
        />
      ))}
      {secretAsks.map(({ callId, request }) => (
        <SecretAskLine key={callId} requestId={request.requestId} name={request.name} state={secretStates?.get(request.requestId) ?? "open"} />
      ))}
      {closing && (
        // The agent's own words, but not a reply to the reader: the secondary
        // colour, and no frame (nothing here asks for anything).
        <p data-slot="turn-settled" className="flex items-start gap-2 text-muted-foreground">
          <CheckCircle2 aria-hidden className="mt-[3.5px] size-[15px] shrink-0 text-faint" />
          <span className="min-w-0 break-words">{closing}</span>
        </p>
      )}
      {dutyMark && (
        // What became of the reply, not a word of the agent's: small and quiet.
        <p data-slot="duty-report-mark" data-outcome={dutyMark.outcome} className="flex items-center gap-1.5 text-2xs text-faint">
          {dutyMark.outcome === "sent"
            ? <Send aria-hidden className="size-3 shrink-0" />
            : <CircleSlash aria-hidden className="size-3 shrink-0" />}
          <span className="min-w-0 break-words">
            {dutyMark.outcome === "sent" ? `Sent to ${dutyMark.to} as the report` : `${NO_REPORT} · not sent to ${dutyMark.to}`}
          </span>
        </p>
      )}
    </div>
  );
}, areAssistantPropsEqual);

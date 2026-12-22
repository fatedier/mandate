import { taskCommentOf, taskReminderOf } from "@shared/task-board";
import { TaskReminderLine } from "@/routes/task-board/TaskReminderLine";
import { Fragment } from "react";
import type { ReactNode } from "react";
import type { AgentMessage, ThreadState } from "@/store/agent-chat";
import { WakeFailureLine } from "./WakeFailureLine";
import { UserMessage } from "./UserMessage";
import { AssistantMessage } from "./AssistantMessage";
import { assistantMessageDraws } from "./assistant-display";
import type { QuestionMarks } from "./ask-lines";
import type { TurnEnding } from "./turn-endings";
import { CompressionSummaryMessage } from "./CompressionSummaryMessage";
import { WorkerMessageLine } from "./WorkerMessageLine";
import { WorkerReportCard } from "./WorkerReportCard";
import { SubagentResultCard } from "./SubagentResultCard";
import { CommandResultLine } from "./CommandResultLine";
import { commandResultOf, subagentResultOf } from "./subagent-lines";
import { workerReportOf } from "@shared/worker-report";
import { projectChangeOf } from "@shared/project-change";
import { modelSwitchOf } from "@shared/model-switch";
import { acpCompactionOf, formatAcpCompactionText } from "@shared/acp-compaction";
import { ModelSwitchBoundary } from "./ModelSwitchBoundary";
import { formatCalendarDate } from "@/lib/format";
import { ChatProvenanceLine } from "./ChatProvenanceLine";
import { provenanceForWake, triggerReason, type ChatProvenance } from "./chatProvenance";
import { ContextBoundary } from "./ContextBoundary";
import type { ToolResultSpec } from "./tool-run-summary";
import {
  foldOpenKey,
  foldsWhenLong,
  rendersNothing,
  sideChatSummaryOpenKey,
  wakeReasonOf,
  type TranscriptRow
} from "./transcript-rows";
import { AssistantReplyGroup } from "./TranscriptRowFrame";
import { PendingUserMessage, UserTextMessage } from "./UserTextMessage";
import type { SecretRequestState } from "@shared/secrets";

export interface TranscriptItemRenderContext {
  agentName: string;
  reportTo: string;
  nameReplies: boolean;
  askedHere: ReadonlySet<string>;
  onRetryFailed?: (localId: string) => Promise<void> | void;
  onOpenWorker?: (workerId: string) => void;
  failureAction: (message: AgentMessage) => (() => Promise<void>) | undefined;
  causeOf: (message: AgentMessage) => ChatProvenance | null;
  dutyMarkOf: (message: AgentMessage) => { outcome: "sent" | "no_report"; to: string } | undefined;
  toolResultsByCallId: Map<string, ToolResultSpec>;
  runningCallId: string | null;
  liveRun: TranscriptRow | null;
  expandedToolIds: Set<string>;
  onToolExpandedChange: (toolCallId: string, expanded: boolean) => void;
  endings: ReadonlyMap<TranscriptRow, TurnEnding>;
  endingCalls: ReadonlySet<string>;
  questionMarks: QuestionMarks;
  secretStates: ReadonlyMap<string, SecretRequestState>;
  wakeReasonsById: ThreadState["wakeReasonsById"];
  renderedWakeProvenanceIds: Set<string>;
  /** True when the thread supports manual model switching (not subagents or read-only views). */
  canSwitchModel?: boolean;
  /** Latest active sticky `model-switch` message ID in the thread, so earlier
   *  sticky notices never show a stale Switch back action while temporary
   *  bridge notices do not hide an active sticky lock's Switch back action. */
  latestStickySwitchId?: string | null;
}

/** The sentence a turn closed with, when its ending is one. */
function closingOf(ending: TurnEnding | undefined): string | undefined {
  return ending?.kind === "settled" ? ending.reason : undefined;
}

/** Renders one transcript row according to its message role, source, and content type. */
export function renderTranscriptItem(
  item: TranscriptRow,
  hasActions: boolean,
  ctx: TranscriptItemRenderContext
): ReactNode {
  if (item.kind === "pending") {
    return (
      <PendingUserMessage
        key={item.pending.localId}
        pending={item.pending}
        askedHere={ctx.askedHere}
        onRetryFailed={ctx.onRetryFailed}
      />
    );
  }
  const m = item.message;
  // Compression summaries are stored with role:"user" (not "system") so the LLM
  // never sees a mid-conversation system message. Render them with the same
  // visual treatment as other system events though, since they're not user input.
  if (m.role === "user" && m.source === "compression") {
    return m.content.type === "summary" ? <CompressionSummaryMessage key={m.id} message={m} /> : null;
  }
  if (m.role === "user" && m.source === "restart-recovery") {
    return (
      <ContextBoundary key={m.id}>
        Mandate restarted · resumed the interrupted turn
      </ContextBoundary>
    );
  }
  // A side chat's first own row is the model's; the user reads where it started.
  if (m.role === "user" && m.source === "side-chat-boundary") {
    return (
      <ContextBoundary key={m.id}>
        <span data-slot="side-chat-start">Started from {ctx.reportTo}'s conversation on {formatCalendarDate(m.createdAt)}. Thread updates don't come here.</span>
      </ContextBoundary>
    );
  }
  if (m.role === "user" && m.source === "project-change") {
    const change = projectChangeOf(m.content);
    return change ? (
      <ContextBoundary key={m.id} title={`${change.projectName}: ${change.from} → ${change.to}`}>
        Working directory changed to <span className="font-mono">{change.to}</span>
      </ContextBoundary>
    ) : null;
  }
  if (m.role === "system" && m.source === "model-switch") {
    const notice = modelSwitchOf(m.content);
    const isActiveStickySwitch = ctx.latestStickySwitchId === undefined || ctx.latestStickySwitchId === m.id;
    return notice ? (
      <ModelSwitchBoundary
        key={m.id}
        threadId={m.threadId}
        notice={notice}
        canSwitchBack={(ctx.canSwitchModel ?? false) && isActiveStickySwitch}
      />
    ) : null;
  }
  if (m.role === "system" && m.source === "acp-compaction") {
    const notice = acpCompactionOf(m.content);
    if (!notice) return null;
    const title = notice.model ? `${notice.providerName} · ${notice.model}` : notice.providerName;
    return (
      <ContextBoundary key={m.id} title={title}>
        <span data-slot="acp-compaction-notice">{formatAcpCompactionText(notice)}</span>
      </ContextBoundary>
    );
  }
  if (m.content.type === "wake_failure") {
    return <WakeFailureLine key={m.id} failure={m.content} at={m.createdAt} action={ctx.failureAction(m)} />;
  }
  if (rendersNothing(item)) return null;
  // A trigger whose wake has not answered (or said nothing): its cause line alone.
  if (triggerReason(m)) {
    const cause = ctx.causeOf(m);
    return cause ? <ChatProvenanceLine key={m.id} provenance={cause} /> : null;
  }
  if (m.role === "user" && m.source === "worker-report") {
    const report = workerReportOf(m.content);
    return report ? <WorkerReportCard key={m.id} report={report} onOpen={ctx.onOpenWorker} /> : null;
  }
  if (m.role === "user" && m.source === "subagent-result") {
    const result = subagentResultOf(m);
    return result ? <SubagentResultCard key={m.id} result={result} /> : null;
  }
  if (m.role === "user" && m.source === "command-result") {
    const result = commandResultOf(m);
    return result ? <CommandResultLine key={m.id} threadId={m.threadId} result={result} /> : null;
  }
  if (m.role === "user" && m.source === "worker-message") {
    return <WorkerMessageLine key={m.id} message={m} named={ctx.nameReplies} />;
  }
  // A task's @agent comment: the owner's words, the task under them; what
  // the model read with it is not drawn.
  const comment = m.role === "user" && m.source === "task-comment" && m.content.type === "text" ? taskCommentOf(m.content.metadata) : null;
  if (comment) {
    return <UserMessage key={m.id} text={comment.text} status="persisted" relayLabel="Task comment" task={{ id: comment.taskId, tooltip: "Open the task" }} />;
  }
  // The reminder the agent got about a task: a faint line.
  const reminder = m.role === "user" && m.source === "task-reminder" && m.content.type === "text" ? taskReminderOf(m.content.metadata) : null;
  if (reminder) return <TaskReminderLine key={m.id} reminder={reminder} agentName={ctx.agentName} />;
  if (m.role === "user") {
    // In a worker's chat the manager's messages are drawn on the user's
    // side, as whoever asks is; they say whose they are, and a long one
    // is folded until opened.
    const foldKey = foldsWhenLong(m) ? foldOpenKey(m.id) : undefined;
    return (
      <UserTextMessage
        key={m.id}
        message={m}
        agentName={ctx.agentName}
        sender={m.source === "manager" ? "Manager" : undefined}
        foldKey={foldKey}
        foldOpen={foldKey !== undefined && ctx.expandedToolIds.has(foldKey)}
        onFoldChange={ctx.onToolExpandedChange}
        summaryOpen={ctx.expandedToolIds.has(sideChatSummaryOpenKey(m.id))}
        askedHere={ctx.askedHere}
      />
    );
  }
  if (m.role === "assistant") {
    const closing = closingOf(ctx.endings.get(item));
    const dutyMark = ctx.dutyMarkOf(m);
    const provenance: ChatProvenance | null = item.cause
      ? ctx.causeOf(item.cause)
      : provenanceForWake(wakeReasonOf(m, ctx.wakeReasonsById));
    const showProvenance = Boolean(provenance && (!m.wakeId || !ctx.renderedWakeProvenanceIds.has(m.wakeId)));
    if (!showProvenance && !hasActions && !assistantMessageDraws({
      message: m,
      runTail: item.runTail,
      toolResultsByCallId: ctx.toolResultsByCallId,
      activeToolCallId: ctx.runningCallId,
      closing,
      callsShownElsewhere: ctx.endingCalls,
      dutyMark
    })) {
      return null;
    }
    if (showProvenance && m.wakeId) ctx.renderedWakeProvenanceIds.add(m.wakeId);
    const assistant = (
      <AssistantMessage
        message={m}
        runTail={item.runTail}
        toolResultsByCallId={ctx.toolResultsByCallId}
        activeToolCallId={ctx.runningCallId}
        liveRun={item === ctx.liveRun}
        expandedToolIds={ctx.expandedToolIds}
        onToolExpandedChange={ctx.onToolExpandedChange}
        closing={closing}
        callsShownElsewhere={ctx.endingCalls}
        questions={ctx.questionMarks}
        secretStates={ctx.secretStates}
        voiceMarker={m.source === "voice"}
        dutyMark={dutyMark}
      />
    );
    return showProvenance && provenance ? (
      <AssistantReplyGroup key={m.id} provenance={provenance}>
        {assistant}
      </AssistantReplyGroup>
    ) : (
      <Fragment key={m.id}>{assistant}</Fragment>
    );
  }
  return null;
}

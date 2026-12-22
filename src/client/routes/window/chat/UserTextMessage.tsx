import { memo, useContext, useMemo } from "react";
import type { AgentMessage, PendingMessage } from "@/store/agent-chat";
import { UserMessage } from "./UserMessage";
import { SideChatSummaryCard } from "./SideChatSummaryCard";
import { VoiceCallSummaryCard } from "./VoiceCallSummaryCard";
import { sideChatSummaryOpenKey } from "./transcript-rows";
import { answersOf } from "@shared/questions";
import { mentionsOf } from "@shared/mentions";
import { pageQuotesOf } from "@shared/page-quotes";
import { JumpToQuestionContext } from "./question-jump-context";

/** A pending (in-flight or failed) user message row. */
export function PendingUserMessage({
  pending,
  askedHere,
  onRetryFailed
}: {
  pending: PendingMessage;
  askedHere: ReadonlySet<string>;
  onRetryFailed?: (localId: string) => Promise<void> | void;
}) {
  const onJumpToQuestion = useContext(JumpToQuestionContext);
  return (
    <UserMessage
      text={pending.content}
      attachments={pending.attachments ?? []}
      status={pending.status}
      error={pending.error}
      answers={pending.answers}
      mentions={pending.mentions}
      pageQuotes={pending.pageQuotes}
      jumpable={pending.answers ? askedHere : undefined}
      onJumpToQuestion={onJumpToQuestion}
      onRetry={
        pending.status === "failed" && onRetryFailed
          ? () => onRetryFailed(pending.localId)
          : undefined
      }
    />
  );
}

interface UserTextMessageProps {
  message: AgentMessage;
  agentName: string;
  sender?: string;
  foldKey?: string;
  foldOpen?: boolean;
  onFoldChange?: (key: string, open: boolean) => void;
  /** A side chat's summary on it is open. */
  summaryOpen?: boolean;
  askedHere: ReadonlySet<string>;
}

function areUserTextPropsEqual(prev: UserTextMessageProps, next: UserTextMessageProps): boolean {
  if (
    prev.message !== next.message ||
    prev.agentName !== next.agentName ||
    prev.sender !== next.sender ||
    prev.foldKey !== next.foldKey ||
    prev.foldOpen !== next.foldOpen ||
    prev.onFoldChange !== next.onFoldChange ||
    prev.summaryOpen !== next.summaryOpen
  ) {
    return false;
  }
  if (prev.askedHere === next.askedHere) return true;
  const answers = answersOf(next.message.content);
  if (answers.length === 0) return true;
  for (const answer of answers) {
    if (prev.askedHere.has(answer.id) !== next.askedHere.has(answer.id)) return false;
  }
  return true;
}

/** A person's persisted message. */
export const UserTextMessage = memo(function UserTextMessage({
  message: m,
  agentName,
  sender,
  foldKey,
  foldOpen,
  onFoldChange,
  summaryOpen = false,
  askedHere
}: UserTextMessageProps) {
  const onJumpToQuestion = useContext(JumpToQuestionContext);
  // One list per message, so the bubble's memo holds while a reply streams.
  const answers = useMemo(() => answersOf(m.content), [m.content]);
  const mentions = useMemo(() => mentionsOf(m.content), [m.content]);
  const pageQuotes = useMemo(() => pageQuotesOf(m.content), [m.content]);
  // A side chat sent to the personal agent: its summary's card, then the note; what
  // the model read of it is not drawn.
  const sideChat = m.content.type === "text" ? m.content.sideChat : undefined;
  const voiceCall = m.content.type === "text" ? m.content.voiceCall : undefined;
  const voiceHandoff = m.content.type === "text" ? m.content.voiceHandoff : undefined;
  if (voiceCall) {
    return (
      <div className="flex flex-col gap-1.5">
        <VoiceCallSummaryCard part={voiceCall} />
      </div>
    );
  }
  const text = sideChat
    ? sideChat.note
    : voiceHandoff
      ? voiceHandoff.request
      : m.content.type === "text"
        ? m.content.text
        : "";
  const attachments = m.content.type === "text" ? (m.content.attachments ?? []) : [];
  const bubble = (
    <UserMessage
      text={text}
      attachments={attachments}
      status="persisted"
      voiceMarker={m.source === "voice"}
      relayLabel={relayLabelOf(m, agentName)}
      task={relayTaskOf(m)}
      sender={sender}
      foldKey={foldKey}
      foldOpen={foldOpen}
      onFoldChange={onFoldChange}
      {...(answers.length > 0 ? { answers, jumpable: askedHere, onJumpToQuestion } : {})}
      {...(mentions.length > 0 ? { mentions } : {})}
      {...(pageQuotes.length > 0 ? { pageQuotes } : {})}
    />
  );
  if (voiceHandoff) {
    return (
      <div className="flex flex-col gap-1">
        <span data-slot="voice-handoff-badge" className="self-end text-2xs font-medium text-muted-foreground">
          From voice call
        </span>
        {bubble}
      </div>
    );
  }
  if (!sideChat) return bubble;
  return (
    // Stretched, so the bubble is as wide as any; the card keeps to the right itself.
    <div className="flex flex-col gap-1.5">
      <SideChatSummaryCard part={sideChat} open={summaryOpen} onOpenChange={(open) => onFoldChange?.(sideChatSummaryOpenKey(m.id), open)} />
      {(sideChat.note || attachments.length > 0) && bubble}
    </div>
  );
}, areUserTextPropsEqual);

/** The task a relayed brief was sent for. */
function relayTaskOf(m: AgentMessage): { id: string; tooltip: string } | undefined {
  const taskId = m.content.type === "text" ? m.content.relay?.taskId : undefined;
  return taskId ? { id: taskId, tooltip: "Sent with the task's description" } : undefined;
}

/** "via <name>" under a message the personal agent sent for the user, "· Voice"
 *  when it was spoken. */
function relayLabelOf(m: AgentMessage, agentName: string): string | undefined {
  const relay = m.content.type === "text" ? m.content.relay : undefined;
  if (!relay) return undefined;
  return relay.spoken ? `via ${agentName} · Voice` : `via ${agentName}`;
}

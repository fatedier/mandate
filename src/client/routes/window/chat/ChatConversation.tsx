import { lazy, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { LazyBoundary } from "@/components/LazyBoundary";
import type { TranscriptPlace } from "./useTranscriptViewport";
import { X } from "lucide-react";
import { useAgentChat } from "@/hooks/useAgentChat";
import { useOpenQuestions } from "@/hooks/useOpenQuestions";
import { useWorkerStrip } from "@/hooks/useWorkerStrip";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { OpenQuestion } from "@shared/questions";
import { scopeKey, useAgentChatStore, type AgentChatScope } from "@/store/agent-chat";
import { useVoiceStore } from "@/store/voice";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useProjectsStore } from "@/store/projects";
import { useCommandsStore } from "@/store/commands";
import { Button } from "@/components/ui/button";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { errorText } from "@shared/error-text";
import { cn } from "@/lib/utils";
const VoiceControlBar = lazy(() =>
  import("@/routes/voice/VoiceControlBar").then((m) => ({ default: m.VoiceControlBar }))
);
import type { AgentMessageAttachment } from "@shared/agent-message-types";
import type { Mention } from "@shared/mentions";
import type { PageQuote } from "@shared/page-quotes";
import { ChatMessageList } from "./ChatMessageList";
import { ChatInput } from "./ChatInput";
import { QuestionDock } from "./QuestionDock";
import { SecretRequestCard } from "./SecretRequestCard";
import { markSecretRequestSettled, useSecretRequests } from "./useSecretRequests";
import { displayPersonalAgentName } from "@shared/personal-agent-name";
import { Shown } from "@/components/Shown";
import { QuestionAnnouncer } from "./QuestionAnnouncer";
import { WorkerStrip } from "./WorkerStrip";
import type { WorkerStripRow } from "./worker-strip";
import { useHeldAnswers } from "./useHeldAnswers";
import { conversationState } from "./command-draft";
import { CHAT_COLUMN_MAX_PX, CHAT_GUTTER_CLASS } from "./chat-column";
import { ThreadModelControl } from "./ThreadModelControl";
import { ShareSelectionContext, useShareSelection } from "./share-selection-state";
import { ShareSelectionBar } from "./ShareSelectionBar";
import { ComposerMention, type ComposerMentionTarget } from "./composer-mention-target";
import { setComposerMentionAvailability } from "./composer-mention-request";
import { PageKeptContext } from "@/lib/page-shown";
import { cardItems, type ShareItem } from "./share-selection";
const ShareDialog = lazy(() =>
  import("./ShareDialog").then((m) => ({ default: m.ShareDialog }))
);

const NO_WORKERS: WorkerStripRow[] = [];
const NO_QUEUED_MESSAGES: never[] = [];

/** Where the transcript's first row would be: its gutters and column. */
function ChatColumnState({ ref, children }: { ref?: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  return (
    <div ref={ref} className={cn("min-w-0 flex-1 px-(--chat-gutter) py-4", CHAT_GUTTER_CLASS)}>
      <div className="mx-auto w-full min-w-0" style={{ maxWidth: CHAT_COLUMN_MAX_PX }}>{children}</div>
    </div>
  );
}

/** One quiet line above the composer, with a way to dismiss it: where voice
 *  says it stopped, and what a typed command answered. */
function ComposerNotice({ slot, children, onDismiss }: { slot: string; children: ReactNode; onDismiss: () => void }) {
  return (
    <div className={cn("w-full min-w-0 px-(--chat-gutter)", CHAT_GUTTER_CLASS)}>
      <div
        data-slot={slot}
        role="status"
        className="mx-auto flex w-full min-w-0 items-center justify-center gap-1 text-xs text-faint"
        style={{ maxWidth: CHAT_COLUMN_MAX_PX }}
      >
        <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
        <Button size="icon-xs" variant="ghost" aria-label="Dismiss" onClick={onDismiss} className="-my-1 shrink-0"><X className="size-3.5" /></Button>
      </div>
    </div>
  );
}

/** One conversation: the manager thread on its page, or a worker's chat in
 *  its tab. The host draws the header; this draws the transcript and input. */
export function ChatConversation({ scope, emptyState, onOpenWorker, readOnlyNote, offerReadBeside, newSince = null, fillDraftRef }: {
  scope: AgentChatScope;
  /** Hands the page a way to read beside while scrolled up (the personal agent's
   *  chat, for its History button). */
  offerReadBeside?: (take: (() => TranscriptPlace | null) | null) => void;
  /** Shown instead of "No messages yet". */
  emptyState?: ReactNode;
  /** Report cards, work-item cards and the strip of workers at work open a worker here. */
  onOpenWorker?: (workerId: string) => void;
  /** A conversation nothing more can be sent to (an archived thread): this
   *  line stands where the composer was, and no turn can be continued. */
  readOnlyNote?: string;
  /** Where the user had read to when they came back (see useReadPoint):
   *  what came after it is marked as new. */
  newSince?: number | null;
  /** Lets the host fill and focus the composer without sending (empty-chat starters). */
  fillDraftRef?: RefObject<((text: string) => void) | null>;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { thread, send, retry, deleteQueued, loadOlder } = useAgentChat(scope, rootRef);
  const ensureThreadLoaded = useAgentChatStore((s) => s.ensureThreadLoaded);
  const cancelWake = useAgentChatStore((s) => s.cancelWake);
  const retryWake = useAgentChatStore((s) => s.retryWake);
  const answerQuestion = useAgentChatStore((s) => s.answerQuestion);
  const continueTurn = useAgentChatStore((s) => s.continueTurn);
  const voiceMode = useVoiceStore((s) => s.voiceMode);
  const connectionState = useVoiceStore((s) => s.connectionState);
  const stopNotice = useVoiceStore((s) => s.stopNotice);
  const resumeVoice = useVoiceStore((s) => s.resumeVoice);
  const dismissStopNotice = useVoiceStore((s) => s.dismissStopNotice);
  const stopVoice = useVoiceStore((s) => s.stopVoice);
  // Voice is the personal agent's: its page carries voice's bar, unless voice
  // went to another device (then Resume here takes it back).
  const isPersonal = scope.type === "personal";
  const voiceMoved = isPersonal && voiceMode && connectionState === "moved";
  const voiceHere = isPersonal && voiceMode && !voiceMoved;

  // A manager thread's entry exists (its id bound) before its first page
  // arrives, so an empty entry is not yet "an empty conversation".
  const key = scopeKey(scope);
  // Picking messages to share: this conversation's, ended by another one.
  const share = useShareSelection(key);
  // Share open: what was picked as it opened, for this conversation only.
  const [shareOpen, setShareOpen] = useState<{ key: string; items: ShareItem[] } | null>(null);
  // Another conversation shown closes it, as it ends the picking: coming back
  // (the browser's Back, then Forward) brings neither back.
  if (shareOpen !== null && (shareOpen.key !== key || !share.selecting)) setShareOpen(null);
  const sharing = share.selecting && shareOpen !== null && shareOpen.key === key;
  useEffect(() => {
    if (!share.selecting || sharing) return;
    const leaveOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) share.leave(); };
    document.addEventListener("keydown", leaveOnEscape);
    return () => document.removeEventListener("keydown", leaveOnEscape);
  }, [share, sharing]);
  const commands = useCommandsStore((s) => s.byScope.get(key));
  const commandNotice = useCommandsStore((s) => s.noticeByScope.get(key) ?? null);
  const loadCommands = useCommandsStore((s) => s.load);
  const runCommand = useCommandsStore((s) => s.run);
  const sayCommand = useCommandsStore((s) => s.say);
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const ready = readyKey === key;
  // Keyed by scope and thread: another conversation's failure never stands
  // here, nor does it outlive the thread it was for (a worker's chat is bound
  // to its thread at the first wake).
  const [loadError, setLoadError] = useState<{ key: string; threadId: string | null; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const request = ensureThreadLoaded(scope);
    // The thread this read is for, taken after the call: a manager thread's
    // id is bound inside it. A failure lands on that thread only.
    const threadId = useAgentChatStore.getState().threadsByScope.get(key)?.threadId ?? null;
    Promise.resolve(request).then(
      () => { if (live) setReadyKey(key); },
      (err: unknown) => {
        if (!live) return;
        setLoadError({ key, threadId, message: errorText(err) });
        setReadyKey(key);
      }
    );
    return () => { live = false; };
  }, [ensureThreadLoaded, scope, key, attempt]);
  // The commands this conversation's server offers, asked for once, after
  // its page: the composer works without them until they arrive.
  useEffect(() => { if (!readOnlyNote) void loadCommands(scope); }, [loadCommands, scope, key, readOnlyNote]);

  const pendingUserMessages = thread?.pendingUserMessages;
  const queuedMessages = useMemo(
    () => (pendingUserMessages && pendingUserMessages.size > 0
      ? [...pendingUserMessages.values()].filter((m) => m.status === "queued")
      : NO_QUEUED_MESSAGES),
    [pendingUserMessages]
  );
  const handleSend = useCallback((content: string, attachments?: AgentMessageAttachment[], mentions?: Mention[], pageQuotes?: PageQuote[]) => {
    void send(content, attachments, mentions, pageQuotes);
  }, [send]);
  const handleCancelWake = useCallback(() => {
    void cancelWake(scope);
  }, [cancelWake, scope]);
  const handleDeleteQueued = useCallback((id: string) => {
    void deleteQueued(id);
  }, [deleteQueued]);
  const handleRetryFailed = useCallback((id: string) => {
    void retry(id);
  }, [retry]);
  const handleRetryWake = useCallback((wakeId: string) => retryWake(scope, wakeId), [retryWake, scope]);
  const handleContinueTurn = useCallback(() => continueTurn(scope), [continueTurn, scope]);
  // Personal/manager/side-chat composers offer all mention categories (a
  // manager thread is not offered to itself). A worker's composer offers only
  // skills readable by that worker (and its project).
  const workerProjectId = useProjectsStore((s) =>
    scope.type === "worker"
      ? s.projects.find((p) => p.workers.some((w) => w.id === scope.workerId))?.id ?? null
      : null
  );
  const mentionTarget = useMemo(() => {
    if (scope.type === "personal" || scope.type === "side_chat") {
      return { excludeId: null, skillScope: "personal" as const };
    }
    if (scope.type === "manager") {
      return { excludeId: scope.threadId, skillScope: "manager" as const };
    }
    if (scope.type === "worker") {
      return { excludeId: null, skillScope: "worker" as const, projectId: workerProjectId, skillsOnly: true };
    }
    return undefined;
  }, [scope, workerProjectId]);
  // A chip in the transcript (a task, a thread, a canvas) is mentioned in
  // this composer from its menu, while the composer is drawn: not in voice,
  // while rows are picked to share, in a thread read only, or in a worker's
  // skills-only composer.
  const insertRef = useRef<((mention: Mention) => void) | null>(null);
  const loadFailed = loadError?.key === key && loadError.threadId === (thread?.threadId ?? null) && !thread?.loaded;
  const waitingForFirstPage = thread === null || (!ready && !thread.loaded);
  const composerShown = !loadFailed && !waitingForFirstPage && !share.selecting && !readOnlyNote && !voiceHere && !voiceMoved;
  // Resource menus outside this conversation (the panel beside it) use this
  // same availability, so they never queue into a composer that is not there.
  const kept = useContext(PageKeptContext);
  useEffect(() => {
    setComposerMentionAvailability(key, composerShown);
    return () => {
      // Activity hides a kept page by tearing down effects without
      // unmounting its state. Only a real, unkept unmount forgets it.
      if (!kept) setComposerMentionAvailability(key, null);
    };
  }, [key, composerShown, kept]);
  const chipMention = useMemo<ComposerMentionTarget | null>(
    () => (mentionTarget && !mentionTarget.skillsOnly && composerShown ? { insert: (mention) => insertRef.current?.(mention), excludeId: mentionTarget.excludeId } : null),
    [mentionTarget, composerShown]
  );
  // A typed command answers on the line above the composer.
  const handleCommand = useCallback(async (text: string, attachments: number) => {
    const result = await runCommand(scope, text, attachments);
    sayCommand(scope, result.message);
    return result.taken;
  }, [runCommand, sayCommand, scope]);
  const clearCommandNotice = useCallback(() => sayCommand(scope, null), [sayCommand, scope]);
  // The questions that wait for the user here stand over the composer; a
  // suggested answer is sent as their own message.
  const questions = useOpenQuestions(scope);
  const openQuestionIds = useMemo(() => new Set(questions.map((question) => question.id)), [questions]);
  const sendAnswer = useCallback(async (question: OpenQuestion, label: string) => {
    const reason = await answerQuestion(scope, question, label);
    // Refused: the question may have closed elsewhere, its event missed here.
    if (reason && scope.type === "manager") void useManagerThreadsStore.getState().refresh(scope.threadId);
    if (reason && scope.type === "personal") void usePersonalAgentStore.getState().refresh();
    return reason;
  }, [answerQuestion, scope]);
  const skipQuestion = useAgentChatStore((s) => s.skipQuestion);
  const sendSkip = useCallback(async (question: OpenQuestion) => {
    const reason = await skipQuestion(scope, question.id);
    if (reason && scope.type === "manager") void useManagerThreadsStore.getState().refresh(scope.threadId);
    if (reason && scope.type === "personal") void usePersonalAgentStore.getState().refresh();
    return reason;
  }, [skipQuestion, scope]);
  const answers = useHeldAnswers(sendAnswer, questions, sendSkip);
  // The last question went with the focus in it: the composer has it next,
  // once (a composer drawn again later is not focused for it).
  const composerId = useId();
  const leaveForComposer = useCallback(() => { document.getElementById(composerId)?.focus(); }, [composerId]);
  // The question over the composer rises in as it is asked and fades out as
  // it goes (Shown); one there as the conversation opened is just there.
  // Drawn until it has gone: only then is nothing above the composer.
  const asking = questions.length > 0;
  // While its agent works, a question waits folded: the reply first.
  const working = thread ? thread.wakePhase.phase !== "idle" : false;
  const [dock, setDock] = useState<"opened" | "arrived" | "gone">(asking ? "opened" : "gone");
  if (asking && dock === "gone") setDock("arrived");
  const dockGone = useCallback(() => setDock("gone"), []);
  // Memoised: the composer is not drawn again for each piece of a reply.
  const questionDock = useMemo(
    () => (dock === "gone" ? null : (
      <Shown
        when={asking}
        appear={dock === "arrived"}
        enter="animate-in fade-in-0 slide-in-from-bottom-2 duration-200"
        exit="animate-out fade-out-0 duration-150"
        className="flex min-h-0 flex-col"
        onGone={dockGone}
        onFocusOut={leaveForComposer}
      >
        <QuestionDock questions={questions} answers={answers} working={working} onLeave={leaveForComposer} />
      </Shown>
    )),
    [dock, asking, dockGone, questions, answers, working, leaveForComposer]
  );
  // An agent's requests for a secret wait over the composer as its questions
  // do; only a manager and the personal agent ask.
  const asksSecrets = (scope.type === "manager" || scope.type === "personal") && !readOnlyNote;
  const secretRequests = useSecretRequests(asksSecrets ? thread?.threadId ?? null : null, thread?.messages);
  const managerTitle = useManagerThreadsStore((s) => (scope.type === "manager" ? s.threads.get(scope.threadId)?.title ?? null : null));
  const personalName = usePersonalAgentStore((s) => displayPersonalAgentName(s.agent?.name ?? ""));
  const secretAsker = scope.type === "personal" ? personalName : managerTitle || "The agent";
  const secretCards = useMemo(
    () => (secretRequests.length === 0 ? null : (
      // At most half the screen, and less where the composer leaves less; it
      // scrolls, so on a short screen every card's buttons stay in reach and
      // the conversation stays in sight. Padded so a field's ring shows.
      <div data-slot="secret-requests" className="-m-0.5 flex max-h-[50dvh] min-h-0 min-w-0 flex-col gap-2 overflow-y-auto p-0.5 animate-in fade-in-0 slide-in-from-bottom-2 duration-200">
        {secretRequests.map((request) => (
          <SecretRequestCard key={request.requestId} request={request} agent={secretAsker} onSettled={markSecretRequestSettled} />
        ))}
      </div>
    )),
    [secretRequests, secretAsker]
  );
  // What is at work for this conversation and will come back to it, over the
  // question: the question is the one that wants the user, so it stands
  // nearest the composer. A manager thread's workers, drawn where their lines
  // can open what they name; any conversation's background tasks. An
  // archived conversation's tasks were stopped with it.
  const isMobile = useIsMobile();
  const stripThreadId = scope.type === "worker" ? thread?.threadId ?? null : scope.threadId;
  // A row's steps or list closing as the strip changes its shape leave
  // focus nowhere: it goes to the row that replaced the one they opened from,
  // else to the composer.
  const stripFocus = useCallback(({ composer }: { composer: boolean }) => {
    const root = rootRef.current;
    const row = root?.querySelector<HTMLElement>('[data-slot="worker-strip"] [data-slot="task-strip-open"], [data-slot="worker-strip"] [data-slot="task-strip-group"]');
    return row ?? (composer ? root?.querySelector<HTMLElement>('[data-slot="composer"] textarea') ?? null : null);
  }, []);
  const { workers, tasks, pinned, holdTask, holdList } = useWorkerStrip({
    workersOf: scope.type === "manager" ? scope.threadId : null,
    tasksOf: readOnlyNote ? null : stripThreadId
  });
  // The thread's model in the composer's toolbar: a subagent's runs on its
  // parent's and has no composer of its own to switch it.
  const modelThreadId = scope.type === "subagent" ? null : stripThreadId;
  const runningWakeId = thread && thread.wakePhase.phase !== "idle" ? thread.wakePhase.wakeId : null;
  const modelTool = useMemo(
    () => (modelThreadId ? <ThreadModelControl threadId={modelThreadId} wakeId={runningWakeId} /> : undefined),
    [modelThreadId, runningWakeId]
  );
  const aboveComposer = useMemo(() => {
    const workerRows = onOpenWorker ? workers : NO_WORKERS;
    const strip = workerRows.length > 0 || tasks.length > 0
      ? <WorkerStrip rows={workerRows} tasks={tasks} threadId={stripThreadId} compact={isMobile} onOpen={onOpenWorker} onTaskPeek={holdTask} pinned={pinned} onListOpen={holdList} focusFallback={stripFocus} />
      : null;
    // The two keep their places whichever is there: the strip coming or
    // going must not mount the question anew.
    return strip || secretCards || questionDock ? <>{strip}{secretCards}{questionDock}</> : null;
  }, [workers, tasks, pinned, holdTask, holdList, stripFocus, stripThreadId, isMobile, onOpenWorker, secretCards, questionDock]);

  // A first page that failed: no transcript to show (an empty one would read
  // as "No messages yet"), and none is coming until asked again.
  if (loadFailed) {
    return (
      <ChatColumnState ref={rootRef}>
        <InlineError
          detail={loadError.message}
          onRetry={() => { setLoadError(null); setReadyKey(null); setAttempt((n) => n + 1); }}
        >
          Couldn't load the conversation.
        </InlineError>
      </ChatColumnState>
    );
  }
  // Until the first page settles: a live row that lands before it is not the
  // transcript (the history before it has not arrived).
  if (waitingForFirstPage) {
    return <ChatColumnState ref={rootRef}><LoadingLine /></ChatColumnState>;
  }
  const wakeBusy = thread.wakePhase.phase !== "idle";
  return (
    <ShareSelectionContext.Provider value={share}>
    <ComposerMention.Provider value={chipMention}>
    <div ref={rootRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ChatMessageList
        thread={thread}
        holdKey={key}
        onLoadOlder={loadOlder}
        {...(offerReadBeside ? { offerReadBeside } : {})}
        onRetryFailed={readOnlyNote ? undefined : handleRetryFailed}
        onRetryWake={readOnlyNote ? undefined : handleRetryWake}
        // A turn that stopped goes on as a message asks it to: the control's,
        // which answers none of the questions the turn had asked.
        onContinue={readOnlyNote ? undefined : handleContinueTurn}
        hideQueuedPending
        emptyHelp={scope.type === "worker" || scope.type === "manager" ? scope.type : null}
        emptyState={emptyState}
        onOpenWorker={onOpenWorker}
        openQuestionIds={openQuestionIds}
        newSince={newSince}
        canSwitchModel={scope.type !== "subagent" && !readOnlyNote}
        readOnly={Boolean(readOnlyNote)}
      />
      <QuestionAnnouncer questions={questions} />
      {/* Voice takes the composer's place; what stood above the composer
          (the strip, where a running task's progress is shown, and a
          question) still stands over it, on the transcript's column. */}
      {!share.selecting && (voiceHere || voiceMoved) && aboveComposer && (
        <div className={cn("flex min-h-0 min-w-0 flex-col px-(--chat-gutter) pb-2", CHAT_GUTTER_CLASS)}>
          <div className="mx-auto flex min-h-0 w-full min-w-0 flex-col" style={{ maxWidth: CHAT_COLUMN_MAX_PX }}>{aboveComposer}</div>
        </div>
      )}
      {share.selecting ? (
        <ShareSelectionBar
          count={share.selected.size}
          onCancel={() => { setShareOpen(null); share.leave(); }}
          onShare={() => setShareOpen({ key, items: cardItems(share.rows(), share.selected) })}
        />
      ) : readOnlyNote ? (
        <div className={cn("w-full min-w-0 px-(--chat-gutter) pb-3", CHAT_GUTTER_CLASS)}>
          <div
            data-slot="archived-note"
            className="mx-auto flex w-full items-center rounded-xl border border-border-soft bg-panel px-3.5 py-2.5 text-sm text-muted-foreground"
            style={{ maxWidth: CHAT_COLUMN_MAX_PX }}
          >
            {readOnlyNote}
          </div>
        </div>
      ) : voiceHere ? (
        <LazyBoundary
          resetKey={key}
          dismissLabel="Stop voice"
          onDismiss={() => stopVoice()}
          fallback={(
            <div className={cn("w-full min-w-0 px-(--chat-gutter) pb-3", CHAT_GUTTER_CLASS)}>
              <div
                data-slot="voice-loading"
                className="mx-auto flex w-full items-center gap-2 rounded-xl border border-border-soft bg-panel px-3.5 py-2 text-sm text-muted-foreground"
                style={{ maxWidth: CHAT_COLUMN_MAX_PX }}
              >
                <span className="flex-1">Voice active…</span>
                <Button size="xs" variant="ghost" onClick={() => stopVoice()}>Stop</Button>
              </div>
            </div>
          )}
        >
          <VoiceControlBar />
        </LazyBoundary>
      ) : voiceMoved ? (
        <div className={cn("w-full min-w-0 px-(--chat-gutter) pb-3", CHAT_GUTTER_CLASS)}>
          <div
            data-slot="voice-moved"
            className="mx-auto flex w-full items-center gap-2 rounded-xl border border-border-soft bg-panel px-3.5 py-2 text-sm text-muted-foreground"
            style={{ maxWidth: CHAT_COLUMN_MAX_PX }}
          >
            <span className="flex-1">Voice moved to another device.</span>
            <Button size="xs" variant="outline" onClick={resumeVoice}>Resume here</Button>
            {/* Leaves voice on this device; the other keeps its voice. */}
            <Button size="xs" variant="ghost" onClick={() => stopVoice()}>Stop</Button>
          </div>
        </div>
      ) : (
        <>
          {isPersonal && !voiceMode && stopNotice && (
            <ComposerNotice slot="voice-stopped" onDismiss={dismissStopNotice}>{stopNotice}</ComposerNotice>
          )}
          {commandNotice && <ComposerNotice slot="command-notice" onDismiss={clearCommandNotice}>{commandNotice}</ComposerNotice>}
          <ChatInput
            scope={scope}
            onSend={handleSend}
            busyHint={wakeBusy}
            onCancel={wakeBusy && thread.wakePhase.wakeId ? handleCancelWake : undefined}
            queuedMessages={queuedMessages}
            onDeleteQueuedMessage={handleDeleteQueued}
            commands={commands}
            commandState={conversationState(thread)}
            onCommand={handleCommand}
            onDraftInput={clearCommandNotice}
            mentions={mentionTarget}
            insertRef={insertRef}
            fillDraftRef={fillDraftRef}
            above={aboveComposer}
            textareaId={composerId}
            tools={modelTool}
          />
        </>
      )}
      {sharing && (
        <LazyBoundary overlay resetKey={key} onDismiss={() => setShareOpen(null)}>
          <ShareDialog
            items={shareOpen.items}
            onClose={() => setShareOpen(null)}
            onDone={() => { setShareOpen(null); share.leave(); }}
          />
        </LazyBoundary>
      )}
    </div>
    </ComposerMention.Provider>
    </ShareSelectionContext.Provider>
  );
}

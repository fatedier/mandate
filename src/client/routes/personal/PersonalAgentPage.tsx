import { useTaskFromAddress } from "@/routes/task-board/task-open";
import { TerminalMenuItems } from "@/routes/terminals/TerminalMenuItems";
import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, History as HistoryIcon, MessagesSquare, MoreHorizontal, PanelRight, SquareCheckBig, StickyNote } from "lucide-react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { useSideChatsStore, sideChatHref } from "@/store/side-chats";
import { errorText } from "@shared/error-text";
import { Button } from "@/components/ui/button";
import { NavButton } from "@/components/NavButton";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { LazyBoundary } from "@/components/LazyBoundary";
import { LoadingLine } from "@/components/ViewState";
import { BackgroundTasksMenuItem, BackgroundTasksPanel } from "@/routes/window/chat/BackgroundTasksList";
import { CompactNowItem } from "@/routes/window/chat/CompactNowItem";
import { useIsMobile } from "@/hooks/useIsMobile";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { useReadPoint } from "@/routes/window/chat/new-replies";
import { ContextBudgetPill } from "@/routes/window/chat/ContextBudgetPill";
import type { TranscriptPlace } from "@/routes/window/chat/useTranscriptViewport";
import { ChatPaneHeader, PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { useAgentChatStore, type AgentMessage } from "@/store/agent-chat";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useProjectsStore } from "@/store/projects";
import { displayPersonalAgentName } from "@shared/personal-agent-name";
import { TmuxBanner } from "./onboarding/TmuxBanner";
import { useSetupStatus } from "./onboarding/useSetupStatus";

const FirstRunOnboarding = lazy(() => import("./onboarding/FirstRunOnboarding").then((m) => ({ default: m.FirstRunOnboarding })));
import { SplitRow } from "@/components/SplitRow";
import { PillTabs } from "@/components/PillTabs";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useAgentPageStore } from "@/store/agent-page";
import { useTasksNeedingYou } from "@/routes/task-board/tasks-panel-tab";
// History keeps its rows loaded while its tab is open, wherever the user is.
import "@/store/history-hold";
import { useSheetBackStep } from "@/routes/threads/sheet-back-step";
import { ReplyTabTargetContext } from "@/routes/reply-tabs/reply-tab-target";
import { AgentPagePane } from "./page/AgentPagePane";
import { handoffIdsOf } from "./handoff-tools";
import { CanvasOpenerProvider } from "@/routes/canvas/CanvasOpenerProvider";
import { FileOpenerProvider } from "@/routes/files/FileOpenerProvider";
import type { FileTarget } from "@/lib/file-link";
import { ComposerMention } from "@/routes/window/chat/composer-mention-target";
import { usePageComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";

const CHAT_STARTERS_NO_PROJECT: ReadonlyArray<{ title: string; prompt: string }> = [
  { title: "Add a project", prompt: "Help me add my first project and check its git status." },
  { title: "Track a task", prompt: "Create a task for what I want to finish today." },
  { title: "See what you can do", prompt: "What can you help me coordinate across threads and workers?" }
];

const CHAT_STARTERS_NO_TMUX: ReadonlyArray<{ title: string; prompt: string }> = [
  { title: "Track a task", prompt: "Create a task for what I want to finish today." },
  { title: "Take a note", prompt: "Save a quick note in memory so we can come back to it later." },
  { title: "See what you can do", prompt: "What can you help me coordinate across threads and workers?" }
];

const CHAT_STARTERS_WITH_PROJECT: ReadonlyArray<{ title: string; prompt: string }> = [
  { title: "Inspect my project", prompt: "Check the status of my project and summarize what's in progress." },
  { title: "Track a task", prompt: "Create a task for what I want to finish today." },
  { title: "See what you can do", prompt: "What can you help me coordinate across threads and workers?" }
];

/** The personal agent's page: unified 2-step first-run onboarding until a
 *  model is connected and the agent is named, then its one conversation. */
export function PersonalAgentPage() {
  const agent = usePersonalAgentStore((s) => s.agent);
  const projects = useProjectsStore((s) => s.projects);
  const projectsLoaded = useProjectsStore((s) => s.loaded);
  const [createdProjectInSetup, setCreatedProjectInSetup] = useState(false);
  const setup = useSetupStatus(Boolean(agent?.named));
  // Capture whether a brand-new unnamed install already had a saved Page panel
  // preference BEFORE onboarding finishes and mounts SplitRow (whose first
  // measurement writes the storage key). That way SSE personalAgentUpdated
  // arriving before the save response still collapses the empty panel.
  const firstRunPanelStateRef = useRef<"unset" | "collapse" | "preserve">("unset");
  // A task named in the address (a notification, a task link) opens in the panel.
  useTaskFromAddress();

  const agentNamed = Boolean(agent?.named);
  const needsModel = Boolean(
    agent
    && setup.status
    && !setup.status.models.ready
    && (setup.status.firstRun || setup.firstRunSession || !agentNamed || setup.status.models.providerCount === 0)
  );
  const setupLoadFailedInSession = Boolean(setup.firstRunSession && !setup.status && setup.error);
  const inOnboarding = !agent || (!agentNamed && !setup.resolved) || needsModel || !agentNamed || setupLoadFailedInSession;

  useLayoutEffect(() => {
    if (!agent) return;
    if (!agent.named) {
      if (firstRunPanelStateRef.current === "unset") {
        try {
          firstRunPanelStateRef.current = window.localStorage.getItem("mandate.agent-page.v1") === null
            ? "collapse"
            : "preserve";
        } catch {
          firstRunPanelStateRef.current = "preserve";
        }
      }
      return;
    }
    if (!inOnboarding && firstRunPanelStateRef.current === "collapse") {
      firstRunPanelStateRef.current = "preserve";
      useAgentPageUi.getState().setOpen(false);
    }
  }, [agent, inOnboarding]);

  if (!agent) return <div className="mx-auto w-full max-w-[44rem] px-4 pt-6"><LoadingLine /></div>;
  // Wait for the initial setup check before choosing Step 1 vs Step 2 on an
  // unnamed install so a fresh start never flashes Step 2 before Step 1.
  if (!agent.named && !setup.resolved) {
    return <div className="mx-auto w-full max-w-[35rem] px-4 pt-8"><LoadingLine /></div>;
  }

  const hasProjects =
    projects.length > 0
    || (!projectsLoaded && (createdProjectInSetup || (setup.status?.projects.count ?? 0) > 0));

  if (inOnboarding) {
    return (
      <LazyBoundary fallback={<div className="mx-auto w-full max-w-[35rem] px-4 pt-8"><LoadingLine /></div>}>
        <FirstRunOnboarding
          status={setup.status}
          statusLoading={setup.loading}
          statusError={setup.error}
          onReloadStatus={setup.reload}
          agentNamed={agent.named}
          voiceConfigured={agent.voiceConfigured}
          hasProjects={hasProjects}
          onProjectCreated={() => setCreatedProjectInSetup(true)}
          needsModel={needsModel}
          firstRunSession={setup.firstRunSession}
          onSessionChange={setup.setFirstRunSession}
        />
      </LazyBoundary>
    );
  }

  const tmuxMissing = Boolean(setup.status && !setup.status.terminal.ready);

  return (
    <PersonalAgentConversation
      threadId={agent.threadId}
      name={displayPersonalAgentName(agent.name)}
      lastVisibleSeq={agent.lastVisibleSeq}
      seenSeq={agent.seenSeq}
      unread={agent.unread}
      hasProjects={hasProjects}
      tmuxMissing={tmuxMissing}
      setupLoading={setup.loading}
      onRecheckSetup={() => void setup.reload()}
    />
  );
}

const handoffIdsCache = new WeakMap<readonly AgentMessage[], string>();
function handoffIdsKey(messages: readonly AgentMessage[] | undefined): string {
  if (!messages || messages.length === 0) return "";
  const cached = handoffIdsCache.get(messages);
  if (cached !== undefined) return cached;
  const key = handoffIdsOf(messages).join(",");
  handoffIdsCache.set(messages, key);
  return key;
}

function PersonalAgentConversation({
  threadId,
  name,
  lastVisibleSeq,
  seenSeq,
  unread,
  hasProjects,
  tmuxMissing,
  setupLoading,
  onRecheckSetup
}: {
  threadId: string;
  name: string;
  lastVisibleSeq: number;
  seenSeq: number;
  unread: boolean;
  hasProjects: boolean;
  tmuxMissing: boolean;
  setupLoading: boolean;
  onRecheckSetup: () => void;
}) {
  // Taken as the page comes into sight, before it marks the conversation seen.
  const readPoint = useReadPoint(threadId, seenSeq, true);
  const scope = useMemo(() => ({ type: "personal" as const, threadId }), [threadId]);
  // The panel is outside the conversation's own provider: its resource menus
  // still mention into this page's composer, and bring it back in sight.
  const pageMention = usePageComposerMentionTarget(scope, null);
  const markSeen = usePersonalAgentStore((s) => s.markSeen);
  const loadHandoffs = usePersonalAgentStore((s) => s.loadHandoffs);
  const shown = useAgentChatStore((s) => s.threadsByScope.get(`personal:${threadId}`)?.loaded ?? false);
  const usage = useAgentChatStore((s) => s.threadsByScope.get(`personal:${threadId}`)?.contextUsage ?? null);
  const isMobile = useIsMobile();
  // A string, cached per messages array so high-frequency store updates (such
  // as messageStreams) stay O(1) while keeping selector output stable.
  const handoffIds = useAgentChatStore((s) => handoffIdsKey(s.threadsByScope.get(`personal:${threadId}`)?.messages));
  // The cards the transcript shows, read as they stand now: on open, when a
  // card appears, and whenever the event stream comes back (a change
  // published while it was down is not sent again). Events keep them current
  // in between; a read that failed is tried again on the next of these.
  useEffect(() => {
    const ids = handoffIds ? handoffIds.split(",") : [];
    if (ids.length === 0) return;
    void loadHandoffs(ids);
    const onReconnect = () => { void loadHandoffs(ids); };
    window.addEventListener("mandate:sse-open", onReconnect);
    return () => window.removeEventListener("mandate:sse-open", onReconnect);
  }, [handoffIds, loadHandoffs]);
  // Seen while on screen and visible, as a thread page marks itself: what it
  // said (the dot), and a notice that lit nothing but is read to all the
  // same, so a later reply's New line goes below it.
  useEffect(() => {
    if (!shown || (!unread && lastVisibleSeq <= seenSeq)) return;
    const mark = () => { if (document.visibilityState === "visible") markSeen(lastVisibleSeq); };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [markSeen, lastVisibleSeq, seenSeq, shown, unread]);
  // On a desktop a canvas opened anywhere on the page opens as a tab beside
  // the chat; a phone opens it full screen, as before.
  const openCanvas = useCallback((canvasId: string) => useAgentPageUi.getState().openCanvas(canvasId), []);
  const openFile = useCallback((target: FileTarget) => useAgentPageUi.getState().openFile(target), []);
  // A reply opened from this chat goes to its page's panel: beside the chat,
  // or the panel on a phone (openReply turns a narrow row to its side).
  const replyTarget = useMemo(() => ({ threadId, open: (tabId: string) => useAgentPageUi.getState().openReply(tabId) }), [threadId]);
  // History reads beside: opened while the chat is scrolled up, it opens at
  // the row being read and the chat goes back to its latest; at the chat's
  // end it opens where it was.
  const readBeside = useRef<(() => TranscriptPlace | null) | null>(null);
  const offerReadBeside = useCallback((take: (() => TranscriptPlace | null) | null) => { readBeside.current = take; }, []);
  const openHistory = useCallback(() => {
    const place = readBeside.current?.() ?? null;
    useAgentPageUi.getState().openHistory(place ?? undefined);
  }, []);
  // A side chat forked from this conversation now, on its own page; one at
  // a time (a second click while it opens opens no second one).
  const navigate = useNavigate();
  const opening = useRef(false);
  const openSideChat = useCallback(() => {
    if (opening.current) return;
    opening.current = true;
    void useSideChatsStore.getState().create().then(
      (id) => { void navigate(sideChatHref(id)); },
      (err: unknown) => { toast.error(`Could not open a side chat: ${errorText(err)}`); }
    ).finally(() => { opening.current = false; });
  }, [navigate]);
  const fillDraftRef = useRef<((text: string) => void) | null>(null);
  const starters = hasProjects
    ? CHAT_STARTERS_WITH_PROJECT
    : tmuxMissing
      ? CHAT_STARTERS_NO_TMUX
      : CHAT_STARTERS_NO_PROJECT;
  const empty = (
    <div className="mx-auto my-auto flex w-full max-w-[34rem] flex-col items-center gap-2 px-3 py-8 text-center text-sm text-muted-foreground">
      <p className="text-base font-semibold text-foreground">{name}</p>
      <p>
        {hasProjects
          ? "I can see every thread and worker. Ask what's going on, or start something new."
          : "Ready when you are. Ask what's going on, or start something new."}
      </p>
      <div data-slot="chat-starters" className="mt-3 grid w-full grid-cols-1 gap-2 text-left @min-[30rem]:grid-cols-3">
        {starters.map((starter) => (
          <button
            key={starter.title}
            type="button"
            onClick={() => fillDraftRef.current?.(starter.prompt)}
            className="flex flex-col gap-1 rounded-lg border border-border-soft bg-panel px-3 py-2.5 text-left transition-colors hover:border-border hover:bg-sel pointer-coarse:min-h-11"
          >
            <span className="text-xs font-semibold text-foreground">{starter.title}</span>
            <span className="text-xs leading-snug text-muted-foreground">{starter.prompt}</span>
          </button>
        ))}
      </div>
    </div>
  );
  const content = (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <PaneHeaderTitle>
        <h1 className="truncate text-sm font-semibold text-foreground">{name}</h1>
      </PaneHeaderTitle>
      {/* How full its context is, as a thread's header says it; then its
          page's way back in (closed, or a narrow row's other side); then its
          menu, which holds History and New side chat at every width. */}
      <PaneHeaderActions>
        <ContextBudgetPill usage={usage} compact={isMobile} />
        <PageToggle />
        <PersonalAgentMenu threadId={threadId} phone={isMobile} onHistory={openHistory} onSideChat={openSideChat} />
      </PaneHeaderActions>
      <ComposerMention.Provider value={pageMention}>
      <PageSplit
        phone={isMobile}
        // The chat spans its pane, so its scrollbar runs at the pane's edge.
        chat={(
          <ReplyTabTargetContext.Provider value={replyTarget}>
            <div className="flex min-h-0 w-full flex-1 flex-col">
              {tmuxMissing ? (
                <div className="mx-auto w-full max-w-[44rem] shrink-0 px-4 pt-3">
                  <TmuxBanner checking={setupLoading} onRecheck={onRecheckSetup} />
                </div>
              ) : null}
              <ChatConversation scope={scope} emptyState={empty} offerReadBeside={offerReadBeside} newSince={readPoint} fillDraftRef={fillDraftRef} />
            </div>
          </ReplyTabTargetContext.Provider>
        )}
        page={<AgentPagePane name={name} threadId={threadId} />}
      />
      </ComposerMention.Provider>
    </div>
  );
  return isMobile ? content : <CanvasOpenerProvider open={openCanvas}><FileOpenerProvider open={openFile}>{content}</FileOpenerProvider></CanvasOpenerProvider>;
}

/** The chat and Personal agent's page side by side (SplitRow); in a narrow row
 *  one at a time. On a phone the page is a step in the history, so Back
 *  returns to the chat. */
function PageSplit({ phone, chat, page }: { phone: boolean; chat: React.ReactNode; page: React.ReactNode }) {
  const open = useAgentPageUi((s) => s.open);
  const maximized = useAgentPageUi((s) => s.maximized);
  const ratio = useAgentPageUi((s) => s.ratio);
  const narrow = useAgentPageUi((s) => s.narrow);
  const narrowView = useAgentPageUi((s) => s.narrowView);
  const ui = useAgentPageUi.getState;
  useSheetBackStep({
    mark: "agentPage",
    open: phone && narrow && open && narrowView === "side",
    readOpen: () => { const s = ui(); return s.narrow && s.open && s.narrowView === "side"; },
    phone,
    onBack: () => ui().setNarrowView("chat"),
    onReturn: () => { ui().setOpen(true); ui().setNarrowView("side"); }
  });
  return (
    <SplitRow
      open={open}
      alwaysNarrow={phone}
      maximized={maximized}
      narrowView={narrowView}
      onNarrow={(next) => ui().setNarrow(next)}
      onNarrowView={(view) => ui().setNarrowView(view)}
      onMaximized={(on) => ui().setMaximized(on)}
      onOpen={() => ui().setOpen(true)}
      ratio={ratio}
      onRatio={(next) => ui().setRatio(next)}
      slots={{ chat: "agent-chat", side: "agent-page" }}
      labels={{ side: "Page", resize: "Resize page", valueSuffix: "page" }}
      // With the panel open or closed on wide desktop, ChatPaneHeader holds
      // the band so maximizing the right pane never re-mounts a redundant
      // global PaneHeader above PanelTabRow.
      chat={<>{!phone && !narrow && <ChatPaneHeader hideConnection={open && maximized} />}{chat}</>}
      side={page}
    />
  );
}

/** A narrow row: Chat and the side, one at a time (Panel: the side holds
 *  tabs beside the page, on a phone too). A wide one: when the side is closed,
 *  Panel opens it again (with a subtle alert dot if tasks need you or the page
 *  update failed); when open, the side pane's own PanelRightClose hides it,
 *  mirroring the left sidebar. */
function PageToggle() {
  const open = useAgentPageUi((s) => s.open);
  const narrow = useAgentPageUi((s) => s.narrow);
  const narrowView = useAgentPageUi((s) => s.narrowView);
  const needYou = useTasksNeedingYou();
  const pageFailed = useAgentPageStore((s) => {
    const write = s.state?.write;
    const latest = s.state?.latest;
    return Boolean(write?.status === "failed" && (!latest || (write.finishedAt ?? "") >= latest.createdAt));
  });
  const hasAttention = needYou > 0 || pageFailed;
  const ui = useAgentPageUi.getState;
  if (narrow) {
    return (
      <PillTabs
        aria-label="View"
        items={[{ id: "chat", label: "Chat" }, { id: "side", label: "Panel" }]}
        value={open && narrowView === "side" ? "side" : "chat"}
        onChange={(view) => {
          if (view === "side") ui().setOpen(true);
          ui().setNarrowView(view);
        }}
      />
    );
  }
  // A phone's page is one side at a time; on wide desktop an open side pane
  // owns its own PanelRightClose collapse button.
  if (open) return null;
  const label = "Show panel";
  return (
    <Button
      variant="ghost"
      size="sm"
      data-slot="panel-toggle"
      aria-pressed={false}
      aria-label={label}
      title={label}
      onClick={() => ui().setOpen(true)}
      className="h-7 gap-1.5 px-2 text-xs text-chrome"
    >
      <PanelRight className="h-3.5 w-3.5" />
      Panel
      {hasAttention && <span aria-hidden data-slot="panel-attention-dot" className="size-1.5 shrink-0 rounded-full bg-destructive" />}
    </Button>
  );
}

/** The personal agent's ⋯ menu: History and New side chat first; then, as a
 *  thread's, its background tasks once it has started one (the list's
 *  surface stays mounted to read them), and Compact now. */
function PersonalAgentMenu({ threadId, phone, onHistory, onSideChat }: { threadId: string; phone: boolean; onHistory: () => void; onSideChat: () => void }) {
  const [tasksOpen, setTasksOpen] = useState(false);
  const [menuButton, setMenuButton] = useState<HTMLButtonElement | null>(null);
  const scope = useMemo(() => ({ type: "personal" as const, threadId }), [threadId]);
  return (
    <>
      {/* Its menu opening closes the list: one of the two at a time. */}
      <DropdownMenu onOpenChange={(menuOpen) => { if (menuOpen) setTasksOpen(false); }}>
        <DropdownMenuTrigger asChild>
          <Button ref={setMenuButton} variant="ghost" size="icon-xs" aria-label="Agent actions" className="text-chrome">
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-w-[min(16rem,calc(100vw-2rem))]">
          <DropdownMenuItem onSelect={onHistory}>
            <HistoryIcon className="h-4 w-4" />
            History
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onSideChat}>
            <MessagesSquare className="h-4 w-4" />
            New side chat
          </DropdownMenuItem>
          {/* A phone has no panel: the owner's tasks are a page of their own. */}
          {phone && (
            <DropdownMenuItem asChild>
              <NavButton to="/tasks" className="w-full">
                <SquareCheckBig className="h-4 w-4" />
                Tasks
              </NavButton>
            </DropdownMenuItem>
          )}
          {phone && (
            <DropdownMenuItem asChild>
              <NavButton to="/notes" className="w-full">
                <StickyNote className="h-4 w-4" />
                Notes
              </NavButton>
            </DropdownMenuItem>
          )}
          {phone && (
            <DropdownMenuItem asChild>
              <NavButton to="/calendar" className="w-full">
                <CalendarDays className="h-4 w-4" />
                Calendar
              </NavButton>
            </DropdownMenuItem>
          )}
          {phone && <TerminalMenuItems />}
          <BackgroundTasksMenuItem threadId={threadId} onOpen={() => setTasksOpen(true)} />
          <CompactNowItem scope={scope} />
        </DropdownMenuContent>
      </DropdownMenu>
      <BackgroundTasksPanel threadId={threadId} open={tasksOpen} onOpenChange={setTasksOpen} anchor={menuButton} side="bottom" align="end" />
    </>
  );
}

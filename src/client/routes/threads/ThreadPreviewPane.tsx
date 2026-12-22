import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { Archive, ArrowUpRight, ChevronDown, ChevronUp, Infinity as InfinityIcon } from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { LoadingLine } from "@/components/ViewState";
import { cn } from "@/lib/utils";
import { threadHref } from "@/lib/worker-href";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { scopeKey, useAgentChatStore } from "@/store/agent-chat";
import { ThreadStateMark } from "@/shell/ThreadStateMark";
import type { ThreadDot } from "@shared/thread-dot";
import { archivedReadOnlyNote } from "./archived-note";
import { ThreadLabelChips } from "./ThreadLabels";
import type { ListedThread } from "./thread-list";

const PROJECT_PILL = "rounded-sm bg-sel/70 px-1.5 py-px text-2xs text-muted-foreground";
const PREVIEW_MOUNT_DEBOUNCE_MS = 120;

export interface ThreadPreviewPaneProps {
  thread: ListedThread;
  dot: ThreadDot;
  when: string;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onArchive?: () => void;
  onDelete?: () => void;
}

/** Read-only inline thread preview rendered in the right pane of Threads'
 *  wide master-detail layout. Does not mark the thread seen so unread or
 *  needs-you indicators stay intact until the user opens the full thread. */
export function ThreadPreviewPane({
  thread,
  dot,
  when,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onArchive,
  onDelete
}: ThreadPreviewPaneProps) {
  const navigate = useNavigate();
  const alreadyLoaded = useAgentChatStore(
    (s) => Boolean(s.threadsByScope.get(scopeKey({ type: "manager", threadId: thread.id }))?.loaded)
  );
  const [settledThreadId, setSettledThreadId] = useState(thread.id);
  useEffect(() => {
    if (alreadyLoaded || settledThreadId === thread.id) return;
    const timer = setTimeout(() => { setSettledThreadId(thread.id); }, PREVIEW_MOUNT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [alreadyLoaded, settledThreadId, thread.id]);
  const mountedThreadId = alreadyLoaded ? thread.id : settledThreadId;
  const scope = useMemo(() => ({ type: "manager" as const, threadId: mountedThreadId }), [mountedThreadId]);
  const previewPending = mountedThreadId !== thread.id;
  const readOnlyNote = thread.archived
    ? archivedReadOnlyNote(thread.at)
    : "Read-only preview — open the thread to reply.";
  const openWorker = useCallback((workerId: string) => {
    void navigate(`${threadHref(thread.id)}?worker=${encodeURIComponent(workerId)}`);
  }, [navigate, thread.id]);

  return (
    <section
      data-slot="thread-preview"
      data-thread-id={thread.id}
      aria-label={`Preview: ${thread.title}`}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <div className="shrink-0 border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {thread.archived ? (
            <span className="inline-flex shrink-0 items-center rounded bg-sel px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
              Archived
            </span>
          ) : (
            <ThreadStateMark dot={dot} compact />
          )}
          <h2
            data-slot="thread-preview-title"
            title={thread.title}
            className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground"
          >
            {thread.title}
          </h2>
          <div className="flex shrink-0 items-center gap-1.5">
            <div className="mr-0.5 flex items-center gap-0.5 border-r border-border-soft pr-1.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-slot="thread-preview-prev"
                aria-label="Previous thread"
                title="Previous thread (↑)"
                disabled={!canPrev}
                onClick={onPrev}
                className="text-chrome hover:text-foreground"
              >
                <ChevronUp className="size-3.5" aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-slot="thread-preview-next"
                aria-label="Next thread"
                title="Next thread (↓)"
                disabled={!canNext}
                onClick={onNext}
                className="text-chrome hover:text-foreground"
              >
                <ChevronDown className="size-3.5" aria-hidden />
              </Button>
            </div>
            {!thread.archived && onArchive && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-slot="thread-preview-archive"
                onClick={onArchive}
                className="text-chrome hover:text-foreground"
              >
                <Archive className="size-3.5" aria-hidden />
                Archive…
              </Button>
            )}
            {thread.archived && onDelete && (
              <Button
                type="button"
                variant="soft-destructive"
                size="xs"
                data-slot="thread-preview-delete"
                onClick={onDelete}
              >
                Delete…
              </Button>
            )}
            <Button variant="outline" size="xs" asChild>
              <NavButton to={threadHref(thread.id)} data-slot="thread-preview-open">
                <ArrowUpRight className="size-3.5 text-chrome" aria-hidden />
                <span>Open thread</span>
              </NavButton>
            </Button>
          </div>
        </div>
        <div
          data-slot="thread-preview-meta"
          className={cn("mt-1.5 flex max-w-full min-w-0 flex-wrap items-center gap-1.5 overflow-hidden text-2xs text-faint")}
        >
          <span className="tabular-nums">
            {thread.archived ? `Archived ${when}` : `Last active ${when}`}
          </span>
          {thread.duty && (
            <span className="shrink-0 rounded-full bg-sel px-[7px] text-[10.5px] leading-[17px] text-muted-foreground">
              On duty
            </span>
          )}
          {thread.longLived && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--status-review)_var(--pill-mix),transparent)] px-[7px] text-[10.5px] leading-[17px] font-medium text-primary-soft shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--status-review)_var(--pill-border-mix),transparent)]">
              <InfinityIcon aria-hidden className="size-3 shrink-0" />
              Long-lived
            </span>
          )}
          {thread.projects.map((project) => (
            <span key={project} data-slot="thread-preview-project" title={project} className={cn(PROJECT_PILL, "max-w-full min-w-0 truncate")}>
              {project}
            </span>
          ))}
          {thread.labels.length > 0 && <ThreadLabelChips labels={thread.labels} chipClassName="max-w-full min-w-0" />}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {previewPending ? (
          <div className="min-w-0 flex-1 px-6 py-4"><LoadingLine /></div>
        ) : (
          <ChatConversation
            key={mountedThreadId}
            scope={scope}
            readOnlyNote={readOnlyNote}
            onOpenWorker={openWorker}
          />
        )}
      </div>
    </section>
  );
}

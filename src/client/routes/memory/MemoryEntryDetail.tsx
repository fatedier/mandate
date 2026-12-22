import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { MemoryEntryDto, MemoryEntryHistoryResponse } from "@shared/api-contracts";
import { NavButton } from "@/components/NavButton";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { CopyButton } from "@/components/CopyButton";
import { MarkdownView } from "@/components/MarkdownView";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { threadHref, workerInThreadHref } from "@/lib/worker-href";
import { findWorkerBySlug, useProjectsStore } from "@/store/projects";
import { formatDateTimeTitle, formatRelativeTime } from "@/lib/format";
import { errorText } from "@shared/error-text";
import { memoryLastUpdate } from "@shared/memory-last-update";
import { entryLocation, SOURCE_LABEL } from "./memory-entry";

function MemoryEntryHeaderMeta({ entry }: { entry: MemoryEntryDto }) {
  const stated = typeof entry.metadata?.statedAt === "string"
    ? entry.metadata.statedAt
    : entry.source === "user"
      ? entry.createdAt
      : null;
  const showCreated = entry.createdAt !== entry.updatedAt;
  const showStated = Boolean(stated && stated !== entry.createdAt);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-chrome">
      <div className="flex min-w-0 flex-wrap items-center">
        <span>{SOURCE_LABEL[entry.source]}</span>
        <Stamp label="updated" value={entry.updatedAt} />
        {showCreated && <Stamp label="created" value={entry.createdAt} />}
        {showStated && stated && <Stamp label="stated" value={stated} />}
      </div>
      <div className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs text-faint">
        <span title={entry.id}>{entry.id.slice(0, 12)}</span>
        <CopyButton text={entry.id} label="Copy memory ID" touchArea={false} className="pointer-coarse:size-9" iconClassName="h-3 w-3" />
      </div>
    </div>
  );
}

function MemoryEntryDetailBody({
  entry,
  history,
  showBodyCopy = false
}: {
  entry: MemoryEntryDto;
  history: ReturnType<typeof useEntryHistory>;
  showBodyCopy?: boolean;
}) {
  const before = memoryLastUpdate(entry)?.previous.content;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
      <Section
        title="memory"
        action={showBodyCopy ? <CopyButton text={entry.content} label="Copy memory" className="-my-1" /> : undefined}
      >
        {/* Rendered as markdown so inline code, emphasis, and lists match
            Browse rows instead of showing raw backticks and asterisks.
            `breaks` preserves single newlines in multi-line plain-text memories. */}
        <div className="rounded-md border border-border-soft bg-panel px-3.5 py-2.5 text-foreground/90">
          <MarkdownView text={entry.content} dense breaks />
        </div>
      </Section>
      {before !== undefined && (
        <Section title="before the last update">
          <div data-slot="memory-before-update" className="rounded-md border border-border-soft bg-sel/25 px-3.5 py-2.5 text-muted-foreground">
            <MarkdownView text={before} dense breaks />
          </div>
        </Section>
      )}
      {entry.userQuote && (
        <Section title="in your words">
          <p className="border-l-2 border-border pl-3 text-sm leading-relaxed text-muted-foreground">“{entry.userQuote}”</p>
        </Section>
      )}
      {history.data?.sourceThread && (
        <Section title="from">
          <SourceThreadLink thread={history.data.sourceThread} />
        </Section>
      )}
      <Section title="history">
        {history.error ? (
          <p className="text-xs text-destructive">{history.error}</p>
        ) : !history.data ? (
          <p className="text-xs text-faint">Loading…</p>
        ) : (
          <ol data-slot="memory-history" className="divide-y divide-border-soft rounded-md border border-border-soft">
            {(Array.isArray(history.data.events) ? history.data.events : []).map((event, index) => (
              <li key={`${event.at}-${index}`} className="flex gap-3 px-3 py-2">
                <span className="w-20 shrink-0 text-2xs text-chrome" title={formatDateTimeTitle(event.at) || undefined}>
                  {formatRelativeTime(event.at)}
                </span>
                {/* A reason may hold a hash or a path with no place to break. */}
                <span className="min-w-0 break-words text-xs leading-relaxed text-foreground">
                  {event.text}
                  {event.detail && <span className="block text-2xs text-chrome">{event.detail}</span>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </Section>
    </div>
  );
}

/** Inline detail pane for Memory → Browse's wide master-detail workbench. */
export function MemoryEntryDetailPanel({
  entry,
  refreshKey = 0,
  resolveProject
}: {
  entry: MemoryEntryDto;
  refreshKey?: number;
  resolveProject?: (projectId: string) => string | undefined;
}) {
  const history = useEntryHistory(entry.id, refreshKey);
  return (
    <div data-slot="memory-detail-panel" className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border-soft bg-panel px-5 py-3.5">
        <div className="flex items-center gap-2 text-base font-semibold">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <EntryLine entry={entry} resolveProject={resolveProject} />
          </div>
          <CopyButton text={entry.content} label="Copy memory" touchArea={false} className="pointer-coarse:size-9" />
        </div>
        <MemoryEntryHeaderMeta entry={entry} />
      </div>
      <MemoryEntryDetailBody entry={entry} history={history} />
    </div>
  );
}

export function MemoryDetailDialog({
  entry,
  open,
  onOpenChange,
  resolveProject
}: {
  entry: MemoryEntryDto | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resolveProject?: (projectId: string) => string | undefined;
}) {
  const history = useEntryHistory(open ? entry?.id ?? null : null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="flex max-h-[85dvh] flex-col gap-0 p-0 sm:max-w-3xl">
        <DialogHeader className="border-b border-border-soft bg-panel py-4 pl-5 pr-12">
          <DialogTitle className="flex flex-wrap items-center gap-2 text-base">
            {entry && <EntryLine entry={entry} resolveProject={resolveProject} />}
          </DialogTitle>
          {entry && <MemoryEntryHeaderMeta entry={entry} />}
        </DialogHeader>
        {entry && <MemoryEntryDetailBody entry={entry} history={history} showBodyCopy />}
      </DialogContent>
    </Dialog>
  );
}

/** The memory's story, read when its dialog or inline panel opens (and
 *  revalidated when `refreshKey` bumps). */
function useEntryHistory(id: string | null, refreshKey = 0) {
  const [state, setState] = useState<{ id: string | null; data: MemoryEntryHistoryResponse | null; error: string }>(
    { id: null, data: null, error: "" }
  );
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    // Deferred by a zero timer like the rest of this page: no state set during the commit.
    const timer = window.setTimeout(() => {
      fetch(api.memoryEntryHistory(id), { signal: controller.signal })
        .then((res) => readJson<MemoryEntryHistoryResponse>(res))
        .then((data) => setState({ id, data, error: "" }))
        .catch((err) => {
          if ((err as Error)?.name !== "AbortError") setState({ id, data: null, error: errorText(err) });
        });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [id, refreshKey]);
  // A previous memory's history is not this one's.
  return state.id === id ? state : { id, data: null, error: "" };
}

function SourceThreadLink({ thread }: { thread: NonNullable<MemoryEntryHistoryResponse["sourceThread"]> }) {
  // A worker's conversation opens in the thread that owns the worker.
  const worker = useProjectsStore((s) => thread.scope === "worker" && thread.projectSlug
    ? findWorkerBySlug(s.bySlug[thread.projectSlug], thread.workerSlug ?? undefined) ?? null
    : null);
  const target = thread.scope === "worker"
    ? { href: worker?.ownerThreadId ? workerInThreadHref(worker.ownerThreadId, worker.id, "chat") : "/projects", label: `${thread.workerName ?? "worker"} (worker)` }
    : thread.scope === "personal"
      ? { href: "/agent", label: "Personal agent" }
      : { href: threadHref(thread.id), label: thread.title ?? "A manager thread" };
  // An archived thread or worker has no page to open, and its worker's
  // slug may since name another worker.
  if (thread.archived) {
    return <span data-slot="memory-source" className="text-sm text-muted-foreground">{target.label} (archived)</span>;
  }
  return (
    <NavButton
      data-slot="memory-source"
      to={target.href}
      className="hit relative inline-flex items-center gap-1 rounded-md border border-border-soft bg-panel px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-border hover:bg-sel"
    >
      {target.label}
      <ChevronRight aria-hidden className="size-3 text-faint" />
    </NavButton>
  );
}

function Stamp({ label, value }: { label: string; value: string }) {
  return (
    <span data-slot="memory-stamp" title={formatDateTimeTitle(value) || undefined}>
      {" · "}
      {label} {formatRelativeTime(value)}
    </span>
  );
}

function Section({
  title,
  action,
  children
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mb-4 last:mb-0">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="label-micro text-chrome">{title}</div>
        {action}
      </div>
      {children}
    </div>
  );
}

/** The type is a category, not a status, so it takes the neutral pill: the
 *  word carries the distinction, and colour stays for things that need
 *  acting on. */
export function TypeBadge({ type }: { type: MemoryEntryDto["type"] }) {
  return <span className="pill pill-neutral">{type}</span>;
}

/** A memory's type, where it lives, and whether it is archived, said one way
 *  in its Browse row and its detail's header (the header had its own
 *  uppercase scope chip, struck through when archived). The type badge
 *  carries the type and the location where it came from, so neither word is
 *  printed twice. */
export function EntryLine({
  entry,
  resolveProject,
  compact = false
}: {
  entry: MemoryEntryDto;
  resolveProject?: (projectId: string) => string | undefined;
  compact?: boolean;
}) {
  return (
    // `contents`: its parts are the caller's own flex items, so a long location
    // truncates cleanly inside its parent flex row.
    <span data-slot="memory-entry-line" className="contents">
      {compact ? (
        <>
          <span className="shrink-0 font-medium text-muted-foreground">{entry.type}</span>
          <span aria-hidden className="shrink-0 text-faint/50">·</span>
        </>
      ) : (
        <TypeBadge type={entry.type} />
      )}
      <span className="min-w-0 truncate text-2xs text-chrome">{entryLocation(entry, resolveProject)}</span>
      {entry.status === "archived" && <span className="shrink-0 text-2xs text-chrome line-through">archived</span>}
    </span>
  );
}

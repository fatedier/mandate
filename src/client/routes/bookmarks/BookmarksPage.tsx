import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import {
  Archive,
  ArrowLeft,
  ArrowUpRight,
  AtSign,
  Bookmark,
  FileText,
  MessageSquare,
  MessageSquareText,
  PanelRight,
  Pencil,
  Search,
  SquareCheckBig,
  StickyNote,
  X
} from "lucide-react";
import { toast } from "sonner";
import { useHasPaneHeaderActionsSlot } from "@/shell/pane-header-context";
import { PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { DeskHeaderTabs } from "@/shell/DeskHeaderTabs";
import { Button } from "@/components/ui/button";
import { NavButton } from "@/components/NavButton";
import { CopyButton } from "@/components/CopyButton";
import { MarkdownView } from "@/components/MarkdownView";
import { InlineError, LoadingLine, StateMessage } from "@/components/ViewState";
import { CanvasView } from "@/routes/canvas/CanvasPage";
import { TaskDetail } from "@/routes/task-board/TaskDetail";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { ComposerMention } from "@/routes/window/chat/composer-mention-target";
import { useStandaloneComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";
import { archivedReadOnlyNote } from "@/routes/threads/archived-note";
import { useBookmarksStore } from "@/store/bookmarks";
import { useCanvasTitles } from "@/store/canvas-titles";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useTaskBoardStore } from "@/store/task-board";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNow } from "@/hooks/useNow";
import { useScrollEdges } from "@/hooks/useScrollEdges";
import { formatDateTimeTitle, formatRelativeTime } from "@/lib/format";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { threadHref } from "@/lib/worker-href";
import { cn } from "@/lib/utils";
import { errorText } from "@shared/error-text";
import { mentionLabel, type Mention } from "@shared/mentions";
import {
  MAX_BOOKMARK_NOTE_CHARS,
  MAX_BOOKMARK_TITLE_CHARS,
  type BookmarkDetailDto,
  type BookmarkDto,
  type BookmarkKind,
  type UpdateBookmarkBody
} from "@shared/api/bookmarks";

type FilterKind = "all" | BookmarkKind;

const SPLIT_MIN_WIDTH = 896;
/** Container width at which desktop Bookmarks lifts its kind tabs and search
 *  into the single-band PaneHeader instead of rendering a separate filter bar. */
const INLINE_HEADER_MIN_WIDTH = 1160;
/** Estimated sidebar width used only before ResizeObserver reports a live box
 *  width (SSR / jsdom). */
const FALLBACK_SIDEBAR_WIDTH = 240;

const FILTER_TABS: readonly { key: FilterKind; label: string }[] = [
  { key: "all", label: "All" },
  { key: "reply", label: "Replies" },
  { key: "canvas", label: "Reports" },
  { key: "thread", label: "Threads" },
  { key: "task", label: "Tasks" }
];

function kindLabel(item: Pick<BookmarkDto, "kind" | "meta">): string {
  if (item.kind === "canvas") return item.meta === "design" ? "Design" : "Report";
  if (item.kind === "reply") return "Reply";
  if (item.kind === "thread") return "Thread";
  return "Task";
}

/** Source text shown beside the kind badge, omitting labels that merely repeat it
 *  (e.g. "Report" next to [Report], "Thread" next to [Thread], or the "Task · " prefix). */
function visibleSourceLabel(item: Pick<BookmarkDto, "kind" | "meta" | "sourceLabel">): string | null {
  const raw = item.sourceLabel?.trim();
  if (!raw) return null;
  if (item.kind === "task") {
    const stripped = raw.replace(/^Task\s*·\s*/i, "").trim();
    return stripped && stripped.toLowerCase() !== "task" ? stripped : null;
  }
  if (raw.toLowerCase() === kindLabel(item).toLowerCase()) return null;
  return raw;
}

function KindIcon({ kind, className }: { kind: BookmarkKind; className?: string }) {
  if (kind === "reply") return <MessageSquareText aria-hidden className={className} />;
  if (kind === "canvas") return <FileText aria-hidden className={className} />;
  if (kind === "thread") return <MessageSquare aria-hidden className={className} />;
  return <SquareCheckBig aria-hidden className={className} />;
}

function kindBadgeClass(kind: BookmarkKind): string {
  if (kind === "reply") return "bg-sel text-status-review";
  if (kind === "canvas") return "bg-sel text-phase-design";
  if (kind === "thread") return "bg-sel text-phase-verifying";
  return "bg-sel text-phase-done";
}

/** Measures the page container width so split view and header consolidation
 *  adapt to half-screen windows, open side drawers, tablets, and phones. */
function useContainerWidth(ref: React.RefObject<HTMLDivElement | null>): number {
  const [width, setWidth] = useState(() => (typeof window !== "undefined" ? Math.max(0, window.innerWidth - FALLBACK_SIDEBAR_WIDTH) : 1200));
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const next = el.getBoundingClientRect().width;
      if (next > 0) setWidth(next);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

/** User-curated bookmarks for model reply snapshots, reports/canvases, threads, and tasks. */
export function BookmarksPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedId = searchParams.get("id")?.trim() || null;
  const requestedToken = requestedId ? `${location.key}:${requestedId}` : null;
  const containerRef = useRef<HTMLDivElement>(null);
  const phone = useIsMobile();
  const hasActionsSlot = useHasPaneHeaderActionsSlot();
  const containerWidth = useContainerWidth(containerRef);
  const wide = !phone && containerWidth >= SPLIT_MIN_WIDTH;
  const inlineHeaderControls = !phone && hasActionsSlot && containerWidth >= INLINE_HEADER_MIN_WIDTH;
  const items = useBookmarksStore((s) => s.items);
  const details = useBookmarksStore((s) => s.details);
  const load = useBookmarksStore((s) => s.load);
  const fetchDetail = useBookmarksStore((s) => s.fetchDetail);
  const update = useBookmarksStore((s) => s.update);
  const remove = useBookmarksStore((s) => s.remove);

  const [filter, setFilter] = useState<FilterKind>("all");
  const [query, setQuery] = useState("");
  const [trackedRequestedToken, setTrackedRequestedToken] = useState<string | null>(requestedToken);
  const [selectedId, setSelectedId] = useState<string | null>(requestedId);
  const [narrowOpenId, setNarrowOpenId] = useState<string | null>(requestedId);
  const [editSignal, setEditSignal] = useState<{ id: string; nonce: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<{ id: string; message: string } | null>(null);
  const [detailRetryNonce, setDetailRetryNonce] = useState(0);

  // Sync deep-link `/bookmarks?id=bmk_...` (e.g. from Cmd+K), keying on location.key
  // so repeated navigation to the same bookmark still resets active filters.
  if (trackedRequestedToken !== requestedToken) {
    setTrackedRequestedToken(requestedToken);
    if (requestedId) {
      setFilter("all");
      setQuery("");
      setSelectedId(requestedId);
      setNarrowOpenId(requestedId);
      setEditSignal(null);
    }
  }

  // Always revalidate on entry so live titles, statuses, and deleted targets stay fresh.
  useEffect(() => {
    let cancelled = false;
    void load().catch((err: unknown) => {
      if (!cancelled && useBookmarksStore.getState().items === null) {
        setLoadError(errorText(err));
      }
    });
    return () => { cancelled = true; };
  }, [load]);

  const counts = useMemo(() => {
    const list = items ?? [];
    const byKind: Record<FilterKind, number> = {
      all: list.length,
      reply: 0,
      canvas: 0,
      thread: 0,
      task: 0
    };
    for (const item of list) byKind[item.kind] += 1;
    return byKind;
  }, [items]);

  const filtered = useMemo(() => {
    const list = items ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((item) => {
      if (filter !== "all" && item.kind !== filter) return false;
      if (!needle) return true;
      return (
        item.title.toLowerCase().includes(needle) ||
        (item.note?.toLowerCase().includes(needle) ?? false) ||
        item.excerpt.toLowerCase().includes(needle) ||
        (item.sourceLabel?.toLowerCase().includes(needle) ?? false)
      );
    });
  }, [items, filter, query]);

  // Active item shown in the right split pane (wide) or full-pane reader (narrow).
  const activeWideItem = useMemo(() => {
    if (filtered.length === 0) return null;
    if (selectedId) {
      const found = filtered.find((item) => item.id === selectedId);
      if (found) return found;
    }
    return filtered[0] ?? null;
  }, [filtered, selectedId]);

  const activeNarrowItem = useMemo(() => {
    if (!narrowOpenId || !items) return null;
    return items.find((item) => item.id === narrowOpenId) ?? null;
  }, [items, narrowOpenId]);

  const activeReaderItem = wide ? activeWideItem : activeNarrowItem;
  const cachedDetail: BookmarkDetailDto | null = activeReaderItem ? (details.get(activeReaderItem.id) ?? null) : null;

  // Fetch full Markdown body on demand whenever a reply bookmark is inspected and not yet cached.
  useEffect(() => {
    if (!activeReaderItem || !activeReaderItem.hasBody || cachedDetail) return;
    const id = activeReaderItem.id;
    let cancelled = false;
    void fetchDetail(id)
      .then(() => {
        if (!cancelled) setDetailError((cur) => (cur?.id === id ? null : cur));
      })
      .catch((err: unknown) => {
        if (!cancelled) setDetailError({ id, message: errorText(err) });
      });
    return () => { cancelled = true; };
  }, [activeReaderItem, cachedDetail, detailRetryNonce, fetchDetail]);

  const clearRequestedIdParam = () => {
    if (!requestedId) return;
    const next = new URLSearchParams(searchParams);
    next.delete("id");
    setSearchParams(next, { replace: true });
  };

  const handleSelectRow = (item: BookmarkDto) => {
    setSelectedId(item.id);
    setEditSignal(null);
    if (requestedId && requestedId !== item.id) clearRequestedIdParam();
    if (wide) return;
    // Narrow layout: Replies open in the full-pane Markdown reader; live non-replies jump straight to their page.
    if (item.kind === "reply" || !item.href) {
      setNarrowOpenId(item.id);
    } else {
      void navigate(item.href);
    }
  };

  const handleEditRow = (item: BookmarkDto) => {
    setSelectedId(item.id);
    if (requestedId && requestedId !== item.id) clearRequestedIdParam();
    if (!wide) {
      setNarrowOpenId(item.id);
    }
    setEditSignal((prev) => ({ id: item.id, nonce: (prev?.nonce ?? 0) + 1 }));
  };

  const handleUpdate = async (item: BookmarkDto, patch: UpdateBookmarkBody): Promise<BookmarkDetailDto> => {
    const updated = await update(item.id, patch);
    toast.success("Bookmark updated");
    return updated;
  };

  const handleRemove = async (item: BookmarkDto) => {
    try {
      await remove(item.id);
      if (narrowOpenId === item.id) setNarrowOpenId(null);
      if (selectedId === item.id) setSelectedId(null);
      if (requestedId === item.id) clearRequestedIdParam();
      toast.success("Removed from Bookmarks");
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const retryLoad = () => {
    setLoadError(null);
    void load().catch((err: unknown) => setLoadError(errorText(err)));
  };

  const showingNarrowReader = !wide && activeNarrowItem !== null;
  const showInlineHeader = inlineHeaderControls && items !== null && items.length > 0 && !showingNarrowReader;

  const filterTabs = (
    <BookmarkFilterTabs
      filter={filter}
      counts={counts}
      compact={showInlineHeader}
      onSelect={(next) => {
        setFilter(next);
        setEditSignal(null);
        clearRequestedIdParam();
      }}
    />
  );

  const searchBox = (
    <label
      className={cn(
        "flex items-center gap-1.5 rounded-[6px] border border-field-border bg-field px-2 text-xs transition-colors focus-within:border-ring pointer-coarse:h-9",
        showInlineHeader ? "h-7 w-44 xl:w-52" : "ml-auto h-7 min-w-[180px] flex-1 sm:max-w-[260px]"
      )}
    >
      <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
      <input
        type="search"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setEditSignal(null);
          clearRequestedIdParam();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && query && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            setQuery("");
          }
        }}
        placeholder="Search bookmarks…"
        aria-label="Search bookmarks"
        className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-faint [&::-webkit-search-cancel-button]:hidden"
      />
      {query && (
        <button
          type="button"
          onClick={() => setQuery("")}
          aria-label="Clear search"
          className="hit relative inline-flex size-4 shrink-0 items-center justify-center rounded-xs text-faint transition-colors hover:bg-sel hover:text-foreground"
        >
          <X className="size-3" aria-hidden />
        </button>
      )}
    </label>
  );

  return (
    <div
      ref={containerRef}
      data-slot="bookmarks-page"
      data-layout={wide ? "split" : "compact"}
      className="@container flex min-h-0 w-full flex-1 flex-col overflow-hidden"
    >
      <PaneHeaderTitle>
        <DeskHeaderTabs active="bookmarks" />
      </PaneHeaderTitle>
      {showInlineHeader && (
        <PaneHeaderActions>
          <div className="flex items-center gap-2">
            {filterTabs}
            <span aria-hidden className="h-4 w-px shrink-0 bg-border-soft" />
            {searchBox}
          </div>
        </PaneHeaderActions>
      )}

      {loadError && items === null ? (
        <div className="mx-auto w-full max-w-[44rem] px-4 pt-6">
          <InlineError onRetry={retryLoad}>Couldn't load bookmarks.</InlineError>
        </div>
      ) : items === null ? (
        <LoadingLine className="p-6" />
      ) : items.length === 0 ? (
        <div className="mx-auto w-full max-w-[32rem] px-4 pt-12">
          <StateMessage title="No bookmarks yet">
            Bookmark items from their ⋯ menu.
          </StateMessage>
        </div>
      ) : showingNarrowReader ? (
        <BookmarkReader
          key={activeNarrowItem.id}
          item={activeNarrowItem}
          detail={cachedDetail}
          loading={activeNarrowItem.hasBody && !cachedDetail && detailError?.id !== activeNarrowItem.id}
          error={detailError?.id === activeNarrowItem.id ? detailError.message : null}
          onBack={() => {
            setNarrowOpenId(null);
            setEditSignal(null);
            clearRequestedIdParam();
          }}
          editTriggerNonce={editSignal?.id === activeNarrowItem.id ? editSignal.nonce : 0}
          onCloseEditor={() => setEditSignal(null)}
          onUpdate={(patch) => handleUpdate(activeNarrowItem, patch)}
          onRemove={() => { void handleRemove(activeNarrowItem); }}
          onRetryDetail={() => {
            setDetailError(null);
            setDetailRetryNonce((n) => n + 1);
          }}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Filter tabs + search */}
          {!showInlineHeader && (
            <div
              data-slot="bookmarks-toolbar"
              className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-border-soft px-4 py-1.5 md:px-6"
            >
              {filterTabs}
              {searchBox}
            </div>
          )}

          {filtered.length === 0 ? (
            <div className="mx-auto w-full max-w-[32rem] px-4 pt-12">
              <StateMessage title="No matching bookmarks" />
            </div>
          ) : (
            <div data-slot="bookmarks-split" className="flex min-h-0 flex-1 overflow-hidden">
              <div
                className={cn(
                  "flex min-h-0 flex-col overflow-hidden",
                  wide ? "w-[22.5rem] xl:w-[24rem] shrink-0 border-r border-border-soft bg-panel/40" : "w-full"
                )}
              >
                {wide && (
                  <div
                    data-slot="bookmarks-split-head"
                    className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] px-3.5 text-2xs text-faint"
                  >
                    <span data-slot="bookmarks-summary" className="truncate tabular-nums">
                      {filtered.length === items.length
                        ? `${filtered.length} ${filtered.length === 1 ? "bookmark" : "bookmarks"}`
                        : `Showing ${filtered.length} of ${items.length}`}
                    </span>
                    <span className="shrink-0">Saved</span>
                  </div>
                )}
                <div
                  data-slot="bookmarks-list"
                  className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto"
                >
                  {filtered.map((item) => {
                    const selected = wide && activeWideItem?.id === item.id;
                    return (
                      <BookmarkListRow
                        key={item.id}
                        item={item}
                        selected={selected}
                        onSelect={() => handleSelectRow(item)}
                        onEdit={() => handleEditRow(item)}
                        onRemove={() => { void handleRemove(item); }}
                      />
                    );
                  })}
                </div>
              </div>

              {wide && activeWideItem && (
                <BookmarkReader
                  key={activeWideItem.id}
                  item={activeWideItem}
                  detail={cachedDetail}
                  loading={activeWideItem.hasBody && !cachedDetail && detailError?.id !== activeWideItem.id}
                  error={detailError?.id === activeWideItem.id ? detailError.message : null}
                  editTriggerNonce={editSignal?.id === activeWideItem.id ? editSignal.nonce : 0}
                  onCloseEditor={() => setEditSignal(null)}
                  onUpdate={(patch) => handleUpdate(activeWideItem, patch)}
                  onRemove={() => { void handleRemove(activeWideItem); }}
                  onRetryDetail={() => {
                    setDetailError(null);
                    setDetailRetryNonce((n) => n + 1);
                  }}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function BookmarkFilterTabs({
  filter,
  counts,
  compact = false,
  onSelect
}: {
  filter: FilterKind;
  counts: Record<FilterKind, number>;
  compact?: boolean;
  onSelect: (next: FilterKind) => void;
}) {
  const { ref, more, onFocus } = useScrollEdges<HTMLDivElement>(filter);
  return (
    <div
      ref={ref}
      role="tablist"
      aria-label="Filter bookmarks by kind"
      data-more={more === "none" ? undefined : more}
      onFocus={onFocus}
      className="scroll-x-edges relative flex max-w-full min-w-0 items-center gap-1 pointer-coarse:-my-2 pointer-coarse:py-2"
    >
      {FILTER_TABS.map((tab) => {
        const active = filter === tab.key;
        const tabCount = counts[tab.key];
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onSelect(tab.key)}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] border px-2 text-xs font-medium whitespace-nowrap transition-colors pointer-coarse:h-9",
              !compact && "px-2.5",
              active
                ? "border-border-soft bg-sel text-foreground"
                : "border-transparent text-chrome hover:bg-sel/60 hover:text-foreground"
            )}
          >
            {!compact && tab.key !== "all" && <KindIcon kind={tab.key} className="size-3.5 shrink-0" />}
            <span>{tab.label}</span>
            <span className="text-2xs tabular-nums text-faint">{tabCount}</span>
          </button>
        );
      })}
    </div>
  );
}

function BookmarkListRow({
  item,
  selected,
  onSelect,
  onEdit,
  onRemove
}: {
  item: BookmarkDto;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <div
      data-slot="bookmark-row"
      data-bookmark-id={item.id}
      data-bookmark-kind={item.kind}
      className={cn(
        "group relative flex items-start gap-2 border-b border-border-soft px-3.5 py-2.5 transition-colors",
        selected
          ? "bg-sel shadow-[inset_2px_0_0_var(--foreground)]"
          : "hover:bg-sel/60"
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium",
              kindBadgeClass(item.kind)
            )}
          >
            <KindIcon kind={item.kind} className="size-3" />
            {kindLabel(item)}
          </span>
          <span title={item.title} className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
            {item.title}
          </span>
        </div>

        {item.note?.trim() && (
          <p
            data-slot="bookmark-row-note"
            className="flex items-start gap-1 text-xs leading-snug text-foreground/85"
          >
            <StickyNote aria-hidden className="mt-0.5 size-3 shrink-0 text-status-input-fg" />
            <span className="line-clamp-1">{item.note.trim()}</span>
          </p>
        )}

        {item.excerpt && (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {item.excerpt}
          </p>
        )}

        <div className="flex min-w-0 items-center gap-1.5 text-2xs text-faint">
          {(() => {
            const source = visibleSourceLabel(item);
            return source ? (
              <>
                <span title={source} className="truncate">{source}</span>
                <span aria-hidden>·</span>
              </>
            ) : null;
          })()}
          <time
            dateTime={item.createdAt}
            title={formatDateTimeTitle(item.createdAt) || undefined}
            className="shrink-0 tabular-nums"
          >
            {formatRelativeTime(item.createdAt)}
          </time>
          {item.kind === "reply" && !item.targetExists && (
            <span className="shrink-0 rounded bg-sel px-1.5 py-0.5 text-2xs text-status-input-fg">
              Snapshot
            </span>
          )}
          {item.kind !== "reply" && !item.targetExists && (
            <span className="shrink-0 rounded bg-sel px-1.5 py-0.5 text-2xs text-faint">
              Deleted
            </span>
          )}
        </div>
      </button>

      <div className="mt-0.5 flex shrink-0 items-center gap-1">
        <button
          type="button"
          data-slot="bookmark-row-edit"
          onClick={(e) => {
            e.stopPropagation();
            onEdit();
          }}
          aria-label={`Edit ${item.title}`}
          title="Edit title or note"
          className={cn(
            "relative inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-chrome transition-opacity hover:bg-background/60 hover:text-foreground pointer-coarse:size-9",
            "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          )}
        >
          <Pencil aria-hidden className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          aria-label={`Remove ${item.title}`}
          title="Remove bookmark"
          className={cn(
            "relative inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-status-input-fg transition-opacity hover:bg-background/60 pointer-coarse:size-9",
            "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          )}
        >
          <Bookmark aria-hidden className="size-3.5 fill-current" />
        </button>
      </div>
    </div>
  );
}

function BookmarkReader({
  item,
  detail,
  loading,
  error,
  editTriggerNonce = 0,
  onBack,
  onCloseEditor,
  onUpdate,
  onRemove,
  onRetryDetail
}: {
  item: BookmarkDto;
  detail: BookmarkDetailDto | null;
  loading: boolean;
  error: string | null;
  editTriggerNonce?: number;
  onBack?: () => void;
  onCloseEditor: () => void;
  onUpdate: (patch: UpdateBookmarkBody) => Promise<BookmarkDetailDto>;
  onRemove: () => void;
  onRetryDetail: () => void;
}) {
  const replyBody = detail?.body ?? null;
  const openLabel = item.kind === "reply" ? "Open thread" : `Open ${kindLabel(item).toLowerCase()}`;
  const pageMention = useContext(ComposerMention);
  const standaloneMention = useStandaloneComposerMentionTarget(!pageMention);
  const mentionTarget = pageMention ?? standaloneMention;
  const agentName = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const canOpenInPersonalAgent = !isMobile && item.kind === "canvas" && item.targetExists;
  const liveCanvasTitle = useCanvasTitles((s) => {
    if (item.kind !== "canvas") return undefined;
    const entry = s.titles.get(item.targetId);
    return entry === null ? null : entry?.title;
  });
  const liveTaskTitle = useTaskBoardStore((s) => {
    if (item.kind !== "task") return undefined;
    if (s.tasks !== null) return s.tasks.get(item.targetId)?.title ?? null;
    if (s.deleted.has(item.targetId)) return null;
    const cached = s.details.get(item.targetId);
    return cached ? (cached.deletedAt ? null : cached.title) : undefined;
  });
  const liveOpenThreadTitle = useManagerThreadsStore((s) =>
    item.kind === "thread" ? (s.threads.get(item.targetId)?.title ?? null) : null
  );
  const bookmarkMention = useMemo<Mention | null>(() => {
    if (!mentionTarget || !item.targetExists) return null;
    if (item.kind === "canvas") {
      if (liveCanvasTitle === null) return null;
      const label = mentionLabel(liveCanvasTitle ?? item.title);
      return label ? { kind: "canvas", id: item.targetId, label } : null;
    }
    if (item.kind === "task") {
      if (liveTaskTitle === null) return null;
      const label = mentionLabel(liveTaskTitle ?? item.title);
      return label ? { kind: "task", id: item.targetId, label } : null;
    }
    if (item.kind === "thread") {
      if (item.meta === "archived" || liveOpenThreadTitle === null || item.targetId === mentionTarget.excludeId) {
        return null;
      }
      const label = mentionLabel(liveOpenThreadTitle);
      return label ? { kind: "thread", id: item.targetId, label } : null;
    }
    return null;
  }, [mentionTarget, item.targetExists, item.kind, item.targetId, item.title, item.meta, liveCanvasTitle, liveTaskTitle, liveOpenThreadTitle]);
  const [editing, setEditing] = useState(editTriggerNonce > 0);
  const [trackedEditNonce, setTrackedEditNonce] = useState(editTriggerNonce);
  const [titleDraft, setTitleDraft] = useState(item.title);
  const [noteDraft, setNoteDraft] = useState(item.note ?? "");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  if (trackedEditNonce !== editTriggerNonce) {
    setTrackedEditNonce(editTriggerNonce);
    if (editTriggerNonce > 0) {
      setTitleDraft(item.title);
      setNoteDraft(item.note ?? "");
      setSaveError(null);
      setEditing(true);
    }
  }

  const openEditor = () => {
    setTitleDraft(item.title);
    setNoteDraft(item.note ?? "");
    setSaveError(null);
    setEditing(true);
  };

  const cancelEditor = () => {
    setEditing(false);
    setSaveError(null);
    onCloseEditor();
  };

  const commitEdit = async (overrideTitle?: string | null) => {
    if (saving) return;
    const nextTitleRaw = overrideTitle !== undefined ? overrideTitle : titleDraft;
    const trimmedTitle = typeof nextTitleRaw === "string" ? nextTitleRaw.trim() : "";
    const trimmedNote = noteDraft.trim();
    const patch: UpdateBookmarkBody = {};
    if (overrideTitle === null) {
      patch.title = null;
    } else if (trimmedTitle === "") {
      if (item.customTitle) patch.title = null;
    } else if (trimmedTitle !== item.title) {
      patch.title = trimmedTitle;
    }
    if (trimmedNote !== (item.note ?? "").trim()) {
      patch.note = trimmedNote;
    }
    if (!("title" in patch) && !("note" in patch)) {
      setEditing(false);
      onCloseEditor();
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await onUpdate(patch);
      setEditing(false);
      onCloseEditor();
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const source = visibleSourceLabel(item);
  const inlineFullBleed = item.kind !== "reply" && item.targetExists;
  const editorForm = editing ? (
    <form
      data-slot="bookmark-editor"
      className={cn(
        "flex flex-col gap-3",
        inlineFullBleed
          ? "max-h-[45%] shrink-0 overflow-y-auto border-b border-border-soft bg-panel px-4 py-3"
          : "mt-4 rounded-lg border border-border-soft bg-panel p-3.5"
      )}
      onSubmit={(e) => {
        e.preventDefault();
        void commitEdit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          cancelEditor();
        }
      }}
    >
      <div className={cn("flex flex-col gap-3", inlineFullBleed && "mx-auto w-full max-w-[48rem]")}>
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={`bmk-title-${item.id}`} className="text-2xs font-medium text-muted-foreground">
              Title
            </label>
            {item.customTitle ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => { void commitEdit(null); }}
                className="text-2xs text-faint underline underline-offset-2 hover:text-foreground disabled:opacity-50"
              >
                Restore original
              </button>
            ) : null}
          </div>
          <input
            id={`bmk-title-${item.id}`}
            aria-label="Bookmark title"
            type="text"
            maxLength={MAX_BOOKMARK_TITLE_CHARS}
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            placeholder="Custom bookmark title (leave blank to restore original)"
            className="h-8 rounded-[6px] border border-field-border bg-field px-2.5 text-xs text-foreground placeholder:text-faint focus:border-ring focus:outline-none pointer-coarse:h-9"
          />
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor={`bmk-note-${item.id}`} className="text-2xs font-medium text-muted-foreground">
            Personal note
          </label>
          <textarea
            id={`bmk-note-${item.id}`}
            aria-label="Bookmark note"
            rows={inlineFullBleed ? 2 : 3}
            maxLength={MAX_BOOKMARK_NOTE_CHARS}
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void commitEdit();
              }
            }}
            placeholder="Add a personal note, tag, or reminder…"
            className="rounded-[6px] border border-field-border bg-field px-2.5 py-2 text-xs leading-relaxed text-foreground placeholder:text-faint focus:border-ring focus:outline-none"
          />
        </div>

        {saveError ? (
          <p data-slot="bookmark-edit-error" className="text-xs text-destructive">
            {saveError}
          </p>
        ) : null}

        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="xs" disabled={saving} onClick={cancelEditor}>
            Cancel
          </Button>
          <Button type="submit" size="xs" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </form>
  ) : null;

  const noteBanner = !editing && item.note?.trim() ? (
    <div
      data-slot="bookmark-note"
      className={cn(
        "flex items-start gap-2 bg-panel text-xs leading-relaxed text-foreground",
        inlineFullBleed
          ? "max-h-32 shrink-0 overflow-y-auto border-b border-border-soft px-4 py-2"
          : "mt-4 rounded-lg border border-border-soft px-3 py-2.5"
      )}
    >
      <StickyNote className="mt-0.5 size-3.5 shrink-0 text-status-input-fg" aria-hidden />
      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{item.note.trim()}</p>
    </div>
  ) : null;

  return (
    <ComposerMention.Provider value={mentionTarget}>
    <div data-slot="bookmark-reader" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] px-4 py-2">
        {onBack && (
          <Button variant="ghost" size="xs" onClick={onBack} className="-ml-1.5 text-chrome hover:text-foreground">
            <ArrowLeft className="size-3.5" aria-hidden />
            Back
          </Button>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium",
              kindBadgeClass(item.kind)
            )}
          >
            <KindIcon kind={item.kind} className="size-3" />
            {kindLabel(item)}
          </span>
          {inlineFullBleed ? (
            <>
              <h2 title={item.title} className="min-w-0 truncate text-sm font-semibold text-foreground">{item.title}</h2>
              {source && (
                <span title={source} className="hidden min-w-0 max-w-[40%] shrink-[2] truncate text-xs text-faint sm:inline">· {source}</span>
              )}
              <span className="hidden shrink-0 text-xs text-faint md:inline">
                · Saved{" "}
                <time dateTime={item.createdAt} title={formatDateTimeTitle(item.createdAt) || undefined}>
                  {formatRelativeTime(item.createdAt)}
                </time>
              </span>
            </>
          ) : (
            source && <span title={source} className="min-w-0 truncate text-xs text-faint">{source}</span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <div className={cn("flex items-center gap-1", (item.href || canOpenInPersonalAgent) && "mr-0.5 border-r border-border-soft pr-1.5")}>
            {replyBody !== null && (
              <CopyButton text={replyBody} label="Copy reply" />
            )}
            {mentionTarget && bookmarkMention && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-slot="bookmark-mention-button"
                title={`Mention in ${agentName}`}
                onClick={() => mentionTarget.insert(bookmarkMention)}
                className="text-chrome hover:text-foreground"
              >
                <AtSign className="size-3.5" aria-hidden />
                <span>Mention</span>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-slot="bookmark-edit-button"
              onClick={() => (editing ? cancelEditor() : openEditor())}
              className="text-chrome hover:text-foreground"
            >
              <Pencil className="size-3.5" aria-hidden />
              <span>{editing ? "Close" : "Edit"}</span>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={onRemove}
              className="text-status-input-fg hover:text-status-input-fg"
            >
              <Bookmark className="size-3.5 fill-current" aria-hidden />
              <span>Saved</span>
            </Button>
          </div>
          {canOpenInPersonalAgent && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-slot="bookmark-open-in-agent"
              title={`Open in ${agentName} side pane`}
              onClick={() => {
                useAgentPageUi.getState().openCanvas(item.targetId);
                void navigate("/agent");
              }}
              className="text-chrome hover:text-foreground"
            >
              <PanelRight aria-hidden className="size-3.5" />
              <span>Open in {agentName}</span>
            </Button>
          )}
          {item.href && (
            <Button variant="outline" size="xs" asChild>
              <NavButton to={item.href} data-slot="bookmark-open-target">
                <ArrowUpRight className="size-3.5 text-chrome" aria-hidden />
                <span>{openLabel}</span>
              </NavButton>
            </Button>
          )}
        </div>
      </div>

      {inlineFullBleed ? (
        <>
          {editorForm}
          {noteBanner}
          <div data-slot={`bookmark-inline-${item.kind}`} className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {item.kind === "canvas" ? (
              <CanvasView key={item.targetId} canvasId={item.targetId} presentation="embed" />
            ) : item.kind === "task" ? (
              <BookmarkTaskView key={item.targetId} taskId={item.targetId} />
            ) : (
              <BookmarkThreadView key={item.targetId} item={item} />
            )}
          </div>
        </>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[48rem] px-5 py-5">
            <h2 className="text-base font-semibold leading-snug text-foreground">{item.title}</h2>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 border-b border-border-soft pb-3 text-xs text-faint">
              <span>
                Saved{" "}
                <time dateTime={item.createdAt} title={formatDateTimeTitle(item.createdAt) || undefined}>
                  {formatRelativeTime(item.createdAt)}
                </time>
              </span>
              {item.repliedAt && (
                <>
                  <span aria-hidden>·</span>
                  <span>
                    Replied{" "}
                    <time dateTime={item.repliedAt} title={formatDateTimeTitle(item.repliedAt) || undefined}>
                      {formatDateTimeTitle(item.repliedAt)}
                    </time>
                  </span>
                </>
              )}
            </div>

            {editorForm}
            {noteBanner}

            {item.kind === "reply" ? (
              <div className="mt-4">
                {(!item.targetExists || item.meta === "archived") && (
                  <div className="mb-4 flex items-start gap-2 rounded-lg border border-border-soft bg-panel px-3 py-2.5 text-xs text-muted-foreground">
                    <Archive className="mt-0.5 size-3.5 shrink-0 text-status-input-fg" aria-hidden />
                    <span>
                      {!item.targetExists
                        ? "Original conversation deleted — saved snapshot."
                        : "Original thread archived — saved snapshot."}
                    </span>
                  </div>
                )}
                {loading && replyBody === null ? (
                  <LoadingLine />
                ) : error && replyBody === null ? (
                  <InlineError onRetry={onRetryDetail}>Couldn't load saved reply.</InlineError>
                ) : replyBody !== null ? (
                  <MarkdownView text={replyBody} />
                ) : (
                  <p className="text-sm text-muted-foreground">{item.excerpt}</p>
                )}
              </div>
            ) : (
              <div className="mt-4 rounded-lg border border-border-soft bg-panel p-4">
                <p className="text-sm text-muted-foreground">
                  This {kindLabel(item).toLowerCase()} was deleted.
                </p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
    </ComposerMention.Provider>
  );
}

/** Interactive inline TaskDetail inside Bookmarks, loading the task on demand if
 *  the board snapshot has not arrived yet. */
function BookmarkTaskView({ taskId }: { taskId: string }) {
  const task = useTaskBoardStore((s) => {
    if (s.tasks !== null) return s.tasks.get(taskId) ?? null;
    if (s.deleted.has(taskId)) return null;
    const detail = s.details.get(taskId);
    return detail && !detail.deletedAt ? detail : null;
  });
  const tasksLoaded = useTaskBoardStore((s) => s.tasks !== null);
  const fetchDetail = useTaskBoardStore((s) => s.fetchDetail);
  const agentName = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const now = useNow();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (task || tasksLoaded) return;
    let cancelled = false;
    void fetchDetail(taskId)
      .then(() => { if (!cancelled) setLoadError(null); })
      .catch((err: unknown) => { if (!cancelled) setLoadError(errorText(err)); });
    return () => { cancelled = true; };
  }, [task, tasksLoaded, fetchDetail, taskId, retryNonce]);

  if (task) {
    return (
      <TaskDetail
        taskId={taskId}
        agentName={agentName}
        now={now}
        onClose={() => {}}
        tab
        hideHeader
      />
    );
  }
  if (tasksLoaded) {
    return (
      <div className="mx-auto w-full max-w-[48rem] px-5 py-5">
        <div className="rounded-lg border border-border-soft bg-panel p-4">
          <p className="text-sm text-muted-foreground">
            This task was deleted.
          </p>
        </div>
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="mx-auto w-full max-w-[48rem] px-5 py-5">
        <InlineError onRetry={() => { setLoadError(null); setRetryNonce((n) => n + 1); }}>
          Couldn't load task.
        </InlineError>
      </div>
    );
  }
  return <LoadingLine className="p-6" />;
}

/** Read-only inline thread transcript inside Bookmarks (supports both manager
 *  threads and side chats without risking accidental replies). */
function BookmarkThreadView({ item }: { item: BookmarkDto }) {
  const navigate = useNavigate();
  const isSideChat = Boolean(item.href?.startsWith("/agent/side-chats/"));
  const scope = useMemo(
    () => (isSideChat
      ? { type: "side_chat" as const, threadId: item.targetId }
      : { type: "manager" as const, threadId: item.targetId }),
    [isSideChat, item.targetId]
  );
  const archivedAt = useManagerThreadsStore(
    (s) => (item.meta === "archived" ? s.archived.find((t) => t.id === item.targetId)?.archivedAt ?? null : null)
  );
  const readOnlyNote = item.meta === "archived"
    ? (archivedAt ? archivedReadOnlyNote(archivedAt) : "Archived thread — read-only bookmark preview.")
    : "Read-only bookmark preview — open the thread to reply.";
  const openWorker = useCallback((workerId: string) => {
    void navigate(`${threadHref(item.targetId)}?worker=${encodeURIComponent(workerId)}`);
  }, [navigate, item.targetId]);
  return (
    <ChatConversation
      scope={scope}
      readOnlyNote={readOnlyNote}
      onOpenWorker={isSideChat ? undefined : openWorker}
    />
  );
}

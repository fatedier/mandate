import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router";
import {
  ArrowUpRight,
  AtSign,
  Bookmark,
  FileText,
  LayoutGrid,
  MessageSquare,
  MoreHorizontal,
  PanelRight,
  Presentation,
  Search,
  Trash2,
  X
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { NavButton } from "@/components/NavButton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { SearchSelect, type SearchSelectOption } from "@/components/ui/search-select";
import { ListRowSkeleton } from "@/components/ui/skeleton";
import { InlineError, StateAction, StateMessage } from "@/components/ViewState";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNow } from "@/hooks/useNow";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { formatDateTimeTitle, formatRelativeTime } from "@/lib/format";
import { startCoalescedSseRefetch } from "@/lib/sse-refetch";
import { cn } from "@/lib/utils";
import { DeskHeaderTabs } from "@/shell/DeskHeaderTabs";
import { useHasPaneHeaderActionsSlot } from "@/shell/pane-header-context";
import { PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { useBookmarkFor, useBookmarksStore } from "@/store/bookmarks";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useSideChatsStore } from "@/store/side-chats";
import { toggleBookmarkAction } from "@/routes/bookmarks/bookmark-actions";
import { ComposerMention } from "@/routes/window/chat/composer-mention-target";
import { useStandaloneComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { mentionLabel } from "@shared/mentions";
import {
  CANVAS_PROJECT_NONE,
  CANVASES_LIST_DEFAULT_LIMIT,
  CANVASES_LIST_MAX_LIMIT,
  type CanvasBrowseItemDto,
  type CanvasesListResponse,
  type CanvasKind,
  type CanvasOriginDto
} from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import { CanvasView } from "./CanvasPage";
import { useOpenCanvas } from "./canvas-opener";
import { deleteCanvasAfterConfirm } from "./delete-canvas";

type FilterKind = "all" | CanvasKind;

const SPLIT_MIN_WIDTH = 896;
/** Container width at which desktop Canvases lifts its kind tabs, project
 *  filter, and search into the single-band PaneHeader instead of showing a
 *  separate filter strip above the split reader. */
const INLINE_HEADER_MIN_WIDTH = 1160;
/** Estimated sidebar width used only before ResizeObserver reports a live box
 *  width (SSR / jsdom). */
const FALLBACK_SIDEBAR_WIDTH = 240;
const SEARCH_DEBOUNCE_MS = 160;

const KIND_TABS: readonly { key: FilterKind; label: string }[] = [
  { key: "all", label: "All" },
  { key: "report", label: "Reports" },
  { key: "design", label: "Designs" }
];

const CANVAS_SOURCE_CHANGED_EVENT = "mandate:canvases-source-changed";

function awaitAbortable(promise: Promise<void> | null, signal: AbortSignal): Promise<void> {
  if (!promise || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void promise.finally(done);
  });
}

function managerThreadTitlesChanged(
  prev: ReturnType<typeof useManagerThreadsStore.getState>,
  next: ReturnType<typeof useManagerThreadsStore.getState>
): boolean {
  if (prev.threads !== next.threads) {
    if (prev.threads.size !== next.threads.size) return true;
    for (const [id, thread] of next.threads) {
      const before = prev.threads.get(id);
      if (!before || before.title !== thread.title) return true;
    }
  }
  if (prev.archived !== next.archived) {
    if (prev.archived.length !== next.archived.length) return true;
    for (let i = 0; i < next.archived.length; i += 1) {
      if (prev.archived[i]?.id !== next.archived[i]?.id || prev.archived[i]?.title !== next.archived[i]?.title) {
        return true;
      }
    }
  }
  return false;
}

function sideChatTitlesChanged(
  prev: ReturnType<typeof useSideChatsStore.getState>,
  next: ReturnType<typeof useSideChatsStore.getState>
): boolean {
  if (prev.sideChats === next.sideChats) return false;
  const a = prev.sideChats ?? [];
  const b = next.sideChats ?? [];
  if (a.length !== b.length) return true;
  const byId = new Map(a.map((chat) => [chat.id, chat.title]));
  for (const chat of b) {
    if (!byId.has(chat.id) || byId.get(chat.id) !== chat.title) return true;
  }
  return false;
}

function originText(origin: CanvasOriginDto | null): string | null {
  if (!origin) return null;
  if (origin.kind === "agent") return "Personal agent";
  if (origin.kind === "worker") return `Worker · ${origin.name}`;
  return origin.name;
}

/** Matches BookmarksPage's split breakpoint so Desk tabs transition between
 *  master-detail and single-column at the exact same container width. */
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

/** Desk → Canvases: master-detail canvas browser on wide panes (left searchable
 *  list + right live CanvasView), collapsing to a single-column list that opens
 *  full-screen on phones and narrow panes. */
export function CanvasesPage() {
  const openCanvas = useOpenCanvas();
  const now = useNow();
  const containerRef = useRef<HTMLDivElement>(null);
  const phone = useIsMobile();
  const hasActionsSlot = useHasPaneHeaderActionsSlot();
  const containerWidth = useContainerWidth(containerRef);
  const wide = !phone && containerWidth >= SPLIT_MIN_WIDTH;
  const inlineHeaderControls = !phone && hasActionsSlot && containerWidth >= INLINE_HEADER_MIN_WIDTH;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const loadBookmarks = useBookmarksStore((s) => s.load);

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kind, setKind] = useState<FilterKind>("all");
  const [projectId, setProjectId] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);

  const [response, setResponse] = useState<CanvasesListResponse | null>(null);
  const [items, setItems] = useState<CanvasBrowseItemDto[]>([]);
  const [loadedFilterKey, setLoadedFilterKey] = useState<string | null>(null);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<{ key: string; message: string } | null>(null);
  const [loadingMoreState, setLoadingMoreState] = useState<{ key: string; seq: number } | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<{ key: string; message: string } | null>(null);
  const [exhaustedForKey, setExhaustedForKey] = useState<string | null>(null);
  const wideListScrollRef = useRef<HTMLDivElement | null>(null);
  const [knownProjectNames, setKnownProjectNames] = useState<Record<string, string>>({});

  const filterGenRef = useRef(0);
  const loadMoreSeqRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const inFlightRefreshRef = useRef<Promise<void> | null>(null);
  const inFlightLoadMoreRef = useRef<Promise<void> | null>(null);
  const itemsRef = useRef<CanvasBrowseItemDto[]>([]);
  const totalRef = useRef(0);
  const lastRefreshFailedRef = useRef(false);
  const loadedCountRef = useRef(CANVASES_LIST_DEFAULT_LIMIT);
  const lastFilterKeyRef = useRef("");

  const filterKey = `${debouncedQuery}\0${kind}\0${projectId}`;
  const requestKey = `${filterKey}\0${retryNonce}`;
  const loading = settledKey !== requestKey;
  const loadingMore = loadingMoreState?.key === requestKey;
  const error = fetchError?.key === requestKey ? fetchError.message : null;
  const activeLoadMoreError = loadMoreError?.key === requestKey ? loadMoreError.message : null;
  const matchesCurrentFilters = loadedFilterKey === filterKey;

  // Debounce typed search while making clears immediate.
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === debouncedQuery) return;
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), trimmed ? SEARCH_DEBOUNCE_MS : 0);
    return () => window.clearTimeout(timer);
  }, [debouncedQuery, query]);

  // Warm bookmarks store so saved-canvas marks stay accurate.
  useEffect(() => {
    void loadBookmarks().catch(() => { /* supplementary state */ });
  }, [loadBookmarks]);

  useEffect(() => {
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    const myFilterGen = ++filterGenRef.current;

    const filtersChanged = filterKey !== lastFilterKeyRef.current;
    lastFilterKeyRef.current = filterKey;
    if (filtersChanged) {
      loadedCountRef.current = CANVASES_LIST_DEFAULT_LIMIT;
    }

    const notifySourceChanged = () => {
      window.dispatchEvent(new CustomEvent(CANVAS_SOURCE_CHANGED_EVENT));
    };
    const unsubManagerThreads = useManagerThreadsStore.subscribe((next, prev) => {
      if (managerThreadTitlesChanged(prev, next)) notifySourceChanged();
    });
    const unsubSideChats = useSideChatsStore.subscribe((next, prev) => {
      if (sideChatTitlesChanged(prev, next)) notifySourceChanged();
    });

    const stopRefetch = startCoalescedSseRefetch({
      events: [
        "mandate:canvas-updated",
        "mandate:thread-workers-changed",
        CANVAS_SOURCE_CHANGED_EVENT,
        "mandate:sse-open"
      ],
      run: async (signal, isDirty) => {
        // Serialize behind any in-flight pagination so background refreshes
        // never discard newly appended pages.
        if (inFlightLoadMoreRef.current) {
          await awaitAbortable(inFlightLoadMoreRef.current, signal);
        }
        if (signal.aborted || filterGenRef.current !== myFilterGen) return;

        const work = (async () => {
          const targetCount = Math.max(CANVASES_LIST_DEFAULT_LIMIT, loadedCountRef.current);

          try {
            const merged: CanvasBrowseItemDto[] = [];
            const seen = new Set<string>();
            let latestBody: CanvasesListResponse | null = null;
            let offset = 0;

            // Refresh the entire currently loaded range through bounded requests so
            // users who paginated past CANVASES_LIST_MAX_LIMIT keep their loaded rows.
            while (offset < targetCount) {
              const chunkLimit = Math.min(CANVASES_LIST_MAX_LIMIT, targetCount - offset);
              const url = api.canvases({
                q: debouncedQuery || undefined,
                kind: kind === "all" ? undefined : kind,
                projectId: projectId || undefined,
                limit: chunkLimit,
                offset
              });
              const res = await fetch(url, { signal });
              const body = await readJson<CanvasesListResponse | { error?: string }>(res);
              if (!res.ok || !body || !("canvases" in body)) {
                const message = body && "error" in body && typeof body.error === "string"
                  ? body.error
                  : `Couldn't load canvases (${res.status})`;
                throw new Error(message);
              }
              if (signal.aborted || filterGenRef.current !== myFilterGen) return;
              latestBody = body;
              for (const item of body.canvases) {
                if (!seen.has(item.id)) {
                  seen.add(item.id);
                  merged.push(item);
                }
              }
              if (body.canvases.length < chunkLimit || offset + body.canvases.length >= body.total) {
                break;
              }
              offset += body.canvases.length;
            }

            if (!latestBody || signal.aborted || filterGenRef.current !== myFilterGen) return;
            if (latestBody.projects.length > 0) {
              setKnownProjectNames((prev) => {
                let changed = false;
                const next = { ...prev };
                for (const proj of latestBody.projects) {
                  if (next[proj.id] !== proj.name) {
                    next[proj.id] = proj.name;
                    changed = true;
                  }
                }
                return changed ? next : prev;
              });
            }
            itemsRef.current = merged;
            totalRef.current = latestBody.total;
            lastRefreshFailedRef.current = false;
            loadedCountRef.current = Math.max(CANVASES_LIST_DEFAULT_LIMIT, merged.length);
            setLoadedFilterKey(filterKey);
            setResponse(latestBody);
            setItems(merged);
            setExhaustedForKey(null);
            setFetchError(null);
          } catch (err: unknown) {
            if (signal.aborted || (err as Error)?.name === "AbortError" || filterGenRef.current !== myFilterGen || isDirty()) return;
            lastRefreshFailedRef.current = true;
            setFetchError({ key: requestKey, message: errorText(err) });
          } finally {
            if (!signal.aborted && filterGenRef.current === myFilterGen) {
              setSettledKey(requestKey);
            }
          }
        })();

        inFlightRefreshRef.current = work;
        try {
          await work;
        } finally {
          if (inFlightRefreshRef.current === work) {
            inFlightRefreshRef.current = null;
          }
        }
      }
    });

    return () => {
      unsubManagerThreads();
      unsubSideChats();
      stopRefetch();
    };
  }, [debouncedQuery, filterKey, kind, projectId, retryNonce, requestKey]);

  useEffect(() => () => {
    loadMoreAbortRef.current?.abort();
  }, []);

  const retry = useCallback(() => setRetryNonce((n) => n + 1), []);

  const loadMore = useCallback(() => {
    if (
      !response ||
      !matchesCurrentFilters ||
      loading ||
      loadingMore ||
      inFlightLoadMoreRef.current ||
      error ||
      exhaustedForKey === requestKey ||
      items.length >= response.total
    ) return;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const myFilterGen = filterGenRef.current;
    const myKey = requestKey;
    const mySeq = ++loadMoreSeqRef.current;
    const releaseLoadingMore = () => {
      setLoadingMoreState((current) => (current?.seq === mySeq ? null : current));
    };
    controller.signal.addEventListener("abort", releaseLoadingMore, { once: true });
    setLoadingMoreState({ key: myKey, seq: mySeq });
    setLoadMoreError(null);

    const work = (async () => {
      try {
        // Wait for any in-flight background refresh to finish first, then
        // paginate from the refreshed offset so rows are never overwritten.
        if (inFlightRefreshRef.current) {
          await awaitAbortable(inFlightRefreshRef.current, controller.signal);
        }
        if (controller.signal.aborted || filterGenRef.current !== myFilterGen || lastRefreshFailedRef.current) return;

        const offset = itemsRef.current.length;
        if (offset >= totalRef.current) return;

        const url = api.canvases({
          q: debouncedQuery || undefined,
          kind: kind === "all" ? undefined : kind,
          projectId: projectId || undefined,
          limit: CANVASES_LIST_DEFAULT_LIMIT,
          offset
        });

        const res = await fetch(url, { signal: controller.signal });
        const body = await readJson<CanvasesListResponse | { error?: string }>(res);
        if (!res.ok || !body || !("canvases" in body)) {
          const message = body && "error" in body && typeof body.error === "string"
            ? body.error
            : `Couldn't load more canvases (${res.status})`;
          throw new Error(message);
        }
        if (controller.signal.aborted || filterGenRef.current !== myFilterGen) return;

        const seen = new Set(itemsRef.current.map((item) => item.id));
        const fresh = body.canvases.filter((item) => !seen.has(item.id));
        const merged = [...itemsRef.current, ...fresh];
        itemsRef.current = merged;
        totalRef.current = body.total;
        loadedCountRef.current = Math.max(CANVASES_LIST_DEFAULT_LIMIT, merged.length);
        setResponse(body);
        setItems(merged);
        if (fresh.length === 0) {
          setExhaustedForKey(myKey);
        }
      } catch (err: unknown) {
        if (controller.signal.aborted || (err as Error)?.name === "AbortError" || filterGenRef.current !== myFilterGen) return;
        setLoadMoreError({ key: myKey, message: errorText(err) });
      } finally {
        releaseLoadingMore();
      }
    })();

    inFlightLoadMoreRef.current = work;
    void work.finally(() => {
      if (inFlightLoadMoreRef.current === work) {
        inFlightLoadMoreRef.current = null;
      }
    });
  }, [debouncedQuery, error, exhaustedForKey, items.length, kind, loading, loadingMore, matchesCurrentFilters, projectId, requestKey, response]);

  const projectOptions = useMemo<SearchSelectOption[]>(() => {
    const opts: SearchSelectOption[] = [{ value: "", label: "All projects" }];
    const projects = response?.projects ?? [];
    for (const proj of projects) {
      opts.push({ value: proj.id, label: proj.name });
    }
    if ((response?.unscopedCount ?? 0) > 0 || projectId === CANVAS_PROJECT_NONE) {
      opts.push({ value: CANVAS_PROJECT_NONE, label: "No project" });
    }
    // Keep a selected project visible if its last canvas was just deleted.
    if (projectId && projectId !== CANVAS_PROJECT_NONE && !opts.some((o) => o.value === projectId)) {
      opts.push({ value: projectId, label: knownProjectNames[projectId] ?? "Selected project" });
    }
    return opts;
  }, [knownProjectNames, projectId, response]);

  const showProjectFilter = projectOptions.length > 2 || projectId !== "";
  const hasFilters = Boolean(query.trim() || kind !== "all" || projectId);
  const clearFilters = () => {
    setQuery("");
    setDebouncedQuery("");
    setKind("all");
    setProjectId("");
  };

  const total = response?.total ?? 0;
  const remaining = Math.max(0, total - items.length);
  const activeWideItem = wide ? (items.find((item) => item.id === selectedId) ?? items[0] ?? null) : null;

  const handleDeleted = useCallback((deletedId: string) => {
    setSelectedId((prev) => {
      const current = itemsRef.current;
      const activeId = (prev !== null && current.some((item) => item.id === prev))
        ? prev
        : (current[0]?.id ?? null);
      if (activeId !== deletedId) return prev;
      const idx = current.findIndex((item) => item.id === deletedId);
      if (idx === -1) return prev;
      const next = current[idx + 1] ?? current[idx - 1] ?? null;
      return next?.id ?? null;
    });
  }, []);

  const handleListKeyDown = useCallback((event: KeyboardEvent<HTMLUListElement>) => {
    if (!wide || items.length === 0) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
    event.preventDefault();
    const currentIndex = items.findIndex((item) => item.id === activeWideItem?.id);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = currentIndex === -1
      ? 0
      : (currentIndex + delta + items.length) % items.length;
    const nextItem = items[nextIndex];
    if (!nextItem) return;
    setSelectedId(nextItem.id);
    const rowButton = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-open-canvas]")]
      .find((el) => el.dataset.openCanvas === nextItem.id);
    rowButton?.focus();
    rowButton?.scrollIntoView?.({ block: "nearest" });
  }, [activeWideItem?.id, items, wide]);

  const kindFilters = (
    <div
      data-slot="canvases-kind-filters"
      role="group"
      aria-label="Canvas kind"
      className="flex flex-wrap items-center gap-1 pointer-coarse:gap-2"
    >
      {KIND_TABS.map((tab) => {
        const active = kind === tab.key;
        const count = response?.counts[tab.key];
        return (
          <button
            key={tab.key}
            type="button"
            data-slot={`canvases-filter-${tab.key}`}
            aria-pressed={active}
            onClick={() => setKind(tab.key)}
            className={cn(
              "hit relative inline-flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-xs font-medium transition-colors",
              active
                ? "border-border-soft bg-sel text-foreground"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-sel/60 hover:text-foreground"
            )}
          >
            <span>{tab.label}</span>
            {count !== undefined && (
              <span className="num text-2xs text-faint">{count}</span>
            )}
          </button>
        );
      })}
    </div>
  );

  const projectFilter = showProjectFilter ? (
    <SearchSelect
      value={projectId}
      onValueChange={setProjectId}
      options={projectOptions}
      searchPlaceholder="Filter projects…"
      aria-label="Filter by project"
      className={cn(
        "h-7 shrink-0 rounded-[6px] px-2.5 text-xs",
        inlineHeaderControls ? "w-36 xl:w-40" : "w-full sm:w-44 max-md:h-9"
      )}
    />
  ) : null;

  const searchBox = (
    <label
      className={cn(
        "flex items-center gap-1.5 rounded-[6px] border border-field-border bg-field px-2 text-xs transition-colors focus-within:border-ring pointer-coarse:h-9",
        inlineHeaderControls ? "h-7 w-44 xl:w-52" : "h-7 min-w-[12rem] flex-1 sm:max-w-72 max-md:h-9"
      )}
    >
      <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
      <input
        type="search"
        data-slot="canvases-search"
        aria-label="Search canvases"
        placeholder={inlineHeaderControls ? "Search canvases" : "Search canvases by title, project, or thread"}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && query && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            setQuery("");
            setDebouncedQuery("");
          }
        }}
        className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-faint [&::-webkit-search-cancel-button]:hidden"
      />
      {query && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => { setQuery(""); setDebouncedQuery(""); }}
          className="hit relative inline-flex size-4 shrink-0 items-center justify-center rounded-xs text-faint transition-colors hover:bg-sel hover:text-foreground"
        >
          <X aria-hidden className="size-3" />
        </button>
      )}
    </label>
  );

  const summaryText = response !== null
    ? (items.length < total
      ? `Showing ${items.length} of ${total}`
      : `${total} ${total === 1 ? "canvas" : "canvases"}`)
    : null;

  const filterBar = (
    <div
      data-slot="canvases-toolbar"
      className={cn("flex flex-col gap-2", wide ? "min-h-10 shrink-0 justify-center border-b border-border-soft px-4 py-1.5 md:px-6" : "")}
    >
      <div className="flex flex-wrap items-center gap-2">
        {kindFilters}

        <div className={cn("flex min-w-0 flex-1 flex-wrap items-center gap-2", wide ? "justify-end" : "w-full basis-full sm:w-auto sm:basis-auto sm:justify-end")}>
          {projectFilter}
          {searchBox}
          {!wide && summaryText && (
            <span data-slot="canvases-summary" className="num shrink-0 text-2xs text-faint">
              {summaryText}
            </span>
          )}
        </div>
      </div>
    </div>
  );

  const hasMoreCanvases =
    remaining > 0 && exhaustedForKey !== requestKey && matchesCurrentFilters && !error;
  const loadMoreSentinelRef = useInfiniteScroll({
    enabled: hasMoreCanvases && !loading && !loadingMore && !activeLoadMoreError,
    onLoadMore: loadMore,
    rootRef: wide ? wideListScrollRef : containerRef,
    rootKey: wide
  });

  const loadMoreFooter = (
    <>
      {activeLoadMoreError && (
        <div className={cn(wide && "px-3 pt-2")}>
          <InlineError onRetry={loadMore}>{activeLoadMoreError}</InlineError>
        </div>
      )}

      {hasMoreCanvases && (
        <div
          ref={loadMoreSentinelRef}
          className={cn("flex items-center justify-between gap-2 text-xs text-faint", wide ? "px-3.5 py-2.5" : "pt-1")}
        >
          <span className="num">Showing {items.length} of {total}</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-slot="canvas-load-more"
            disabled={loadingMore}
            onClick={loadMore}
          >
            {loadingMore ? "Loading…" : `Load more (${remaining} left)`}
          </Button>
        </div>
      )}
    </>
  );

  const emptyOrErrorBody = response === null && loading && !error ? (
    <div className={cn(wide && "mx-auto w-full max-w-[1040px] px-6 py-4")}>
      <ListRowSkeleton rows={6} />
    </div>
  ) : response === null && error ? (
    <div className={cn(wide && "mx-auto w-full max-w-[32rem] px-4 pt-12")}>
      <StateMessage
        title="Couldn't load canvases"
        detail={error}
        action={<StateAction onClick={retry}>Retry</StateAction>}
      />
    </div>
  ) : items.length === 0 ? (
    hasFilters ? (
      <div
        data-slot="canvases-empty-filtered"
        className={cn(
          "flex flex-col items-center gap-2.5 rounded-lg border border-border-soft bg-panel px-4 py-12 text-center",
          wide && "mx-auto mt-10 w-full max-w-[32rem]"
        )}
      >
        <p className="text-sm text-muted-foreground">No canvases match your filters.</p>
        <Button type="button" variant="outline" size="xs" onClick={clearFilters}>
          Clear filters
        </Button>
      </div>
    ) : (
      <div data-slot="canvases-empty" className="py-16 text-center">
        <Presentation aria-hidden className="mx-auto size-8 text-chrome/50" />
        <h2 className="mt-3 text-base font-semibold text-foreground">No canvases yet</h2>
        <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
          Reports and frontend designs created in your threads will appear here.
        </p>
      </div>
    )
  ) : null;

  return (
    <div
      ref={containerRef}
      data-slot="canvases-page"
      className={cn("flex min-h-0 flex-1 flex-col", wide ? "h-full overflow-hidden" : "overflow-y-auto")}
    >
      <PaneHeaderTitle>
        <DeskHeaderTabs active="canvases" />
      </PaneHeaderTitle>
      {inlineHeaderControls && (
        <PaneHeaderActions>
          <div className="flex items-center gap-2">
            {kindFilters}
            <span aria-hidden className="h-4 w-px shrink-0 bg-border-soft" />
            {projectFilter}
            {searchBox}
          </div>
        </PaneHeaderActions>
      )}

      {wide ? (
        <>
          {!inlineHeaderControls && filterBar}
          {response !== null && error && (
            <div className="shrink-0 px-4 pt-2 md:px-6">
              <InlineError onRetry={retry}>{error}</InlineError>
            </div>
          )}
          {emptyOrErrorBody ?? (
            <div data-slot="canvases-split" className="flex min-h-0 flex-1 overflow-hidden">
              <div className="flex min-h-0 w-[22.5rem] xl:w-[24rem] shrink-0 flex-col overflow-hidden border-r border-border-soft bg-panel/40">
                <div
                  data-slot="canvases-split-head"
                  className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] px-3.5 text-2xs text-faint"
                >
                  <span data-slot="canvases-summary" className="truncate tabular-nums">
                    {summaryText ?? ""}
                  </span>
                  <span aria-hidden className="shrink-0">↑ / ↓</span>
                </div>
                <div ref={wideListScrollRef} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
                  <ul
                    data-slot="canvases-list"
                    onKeyDown={handleListKeyDown}
                    className={cn(
                      "flex flex-col transition-opacity",
                      loading && "opacity-65"
                    )}
                  >
                    {items.map((item) => (
                      <CanvasListRow
                        key={item.id}
                        item={item}
                        now={now}
                        compact
                        selected={activeWideItem?.id === item.id}
                        onOpen={() => setSelectedId(item.id)}
                        onDeleted={() => handleDeleted(item.id)}
                      />
                    ))}
                  </ul>
                  {loadMoreFooter}
                </div>
              </div>
              {activeWideItem && (
                <CanvasReader
                  key={activeWideItem.id}
                  item={activeWideItem}
                  now={now}
                  onOpenFullScreen={() => openCanvas(activeWideItem.id)}
                  onDeleted={() => handleDeleted(activeWideItem.id)}
                />
              )}
            </div>
          )}
        </>
      ) : (
        <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-3 px-4 pt-3 pb-6 md:px-8">
          {filterBar}
          {response !== null && error && (
            <InlineError onRetry={retry}>{error}</InlineError>
          )}
          {emptyOrErrorBody ?? (
            <>
              <ul
                data-slot="canvases-list"
                className={cn(
                  "divide-y divide-border-soft overflow-hidden rounded-lg border border-border-soft bg-panel transition-opacity",
                  loading && "opacity-65"
                )}
              >
                {items.map((item) => (
                  <CanvasListRow
                    key={item.id}
                    item={item}
                    now={now}
                    onOpen={() => openCanvas(item.id)}
                    onDeleted={() => handleDeleted(item.id)}
                  />
                ))}
              </ul>
              {loadMoreFooter}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function CanvasReader({
  item,
  now,
  onOpenFullScreen,
  onDeleted
}: {
  item: CanvasBrowseItemDto;
  now: number;
  onOpenFullScreen: () => void;
  onDeleted: () => void;
}) {
  const existingBookmark = useBookmarkFor("canvas", item.id);
  const pageMention = useContext(ComposerMention);
  const standaloneMention = useStandaloneComposerMentionTarget(!pageMention);
  const mentionTarget = pageMention ?? standaloneMention;
  const agentName = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const isDesign = item.kind === "design";
  const originLabel = originText(item.origin);
  const source = [item.projectName, originLabel].filter(Boolean).join(" · ");
  const canvasMention = useMemo(() => {
    if (!mentionTarget) return null;
    const label = mentionLabel(item.title);
    return label ? { kind: "canvas" as const, id: item.id, label } : null;
  }, [mentionTarget, item.id, item.title]);

  const onToggleBookmark = () => {
    if (bookmarkBusy) return;
    setBookmarkBusy(true);
    void toggleBookmarkAction({ kind: "canvas", targetId: item.id }, existingBookmark)
      .finally(() => setBookmarkBusy(false));
  };

  const onDelete = () => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    void deleteCanvasAfterConfirm({ id: item.id, title: item.title, workerId: item.workerId })
      .then((deleted) => { if (deleted) onDeleted(); })
      .finally(() => setDeleteBusy(false));
  };

  return (
    <ComposerMention.Provider value={mentionTarget}>
    <div data-slot="canvas-reader" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] px-4 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium",
              isDesign ? "bg-sel text-phase-design" : "bg-sel text-status-review"
            )}
          >
            {isDesign ? <LayoutGrid className="size-3" aria-hidden /> : <FileText className="size-3" aria-hidden />}
            {isDesign ? "Design" : "Report"}
          </span>
          <h2 title={item.title} className="min-w-0 truncate text-sm font-semibold text-foreground">
            {item.title}
          </h2>
          {source && (
            <span title={source} className="hidden min-w-0 max-w-[36%] shrink-[2] truncate text-xs text-faint lg:inline">
              · {source}
            </span>
          )}
          <span className="hidden shrink-0 text-xs text-faint xl:inline">
            ·{" "}
            <time dateTime={item.updatedAt} title={formatDateTimeTitle(item.updatedAt) || undefined}>
              {formatRelativeTime(item.updatedAt, now)}
            </time>
          </span>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <div className="mr-0.5 flex items-center gap-0.5 border-r border-border-soft pr-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-slot="canvas-reader-bookmark"
              disabled={bookmarkBusy}
              aria-label={existingBookmark ? "Remove bookmark" : "Bookmark canvas"}
              aria-pressed={Boolean(existingBookmark)}
              title={existingBookmark ? "Remove bookmark" : "Bookmark"}
              onClick={onToggleBookmark}
              className={cn(existingBookmark ? "text-status-input-fg" : "text-chrome hover:text-foreground")}
            >
              <Bookmark aria-hidden className={cn("size-3.5", existingBookmark && "fill-current")} />
            </Button>
            {mentionTarget && canvasMention && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-slot="canvas-reader-mention"
                title={`Mention in ${agentName}`}
                onClick={() => mentionTarget.insert(canvasMention)}
                className="text-chrome hover:text-foreground"
              >
                <AtSign aria-hidden className="size-3.5" />
                <span>Mention</span>
              </Button>
            )}
            {item.originPath && (
              <Button variant="ghost" size="xs" asChild className="text-chrome hover:text-foreground">
                <NavButton
                  to={item.originPath}
                  data-slot="canvas-reader-origin"
                  title={originLabel ? `Open ${originLabel}` : "Open source conversation"}
                >
                  <MessageSquare aria-hidden className="size-3.5" />
                  <span>Source</span>
                </NavButton>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-slot="canvas-reader-delete"
              disabled={deleteBusy}
              aria-label={`Delete ${item.title}`}
              title="Delete canvas"
              onClick={onDelete}
              className="text-chrome hover:text-destructive"
            >
              <Trash2 aria-hidden className="size-3.5" />
            </Button>
          </div>
          {!isMobile && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-slot="canvas-reader-open-in-agent"
              title={`Open in ${agentName} side pane`}
              onClick={() => {
                useAgentPageUi.getState().openCanvas(item.id);
                void navigate("/agent");
              }}
              className="text-chrome hover:text-foreground"
            >
              <PanelRight aria-hidden className="size-3.5" />
              <span>Open in {agentName}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-slot="canvas-open-fullscreen"
            onClick={onOpenFullScreen}
          >
            <ArrowUpRight aria-hidden className="size-3.5 text-chrome" />
            <span>Open</span>
          </Button>
        </div>
      </div>

      <div data-slot="canvas-reader-view" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <CanvasView key={item.id} canvasId={item.id} presentation="embed" />
      </div>
    </div>
    </ComposerMention.Provider>
  );
}

function CanvasListRow({
  item,
  now,
  compact = false,
  selected = false,
  onOpen,
  onDeleted
}: {
  item: CanvasBrowseItemDto;
  now: number;
  compact?: boolean;
  selected?: boolean;
  onOpen: () => void;
  onDeleted?: () => void;
}) {
  const existingBookmark = useBookmarkFor("canvas", item.id);
  const pageMention = useContext(ComposerMention);
  const standaloneMention = useStandaloneComposerMentionTarget(!pageMention && !compact);
  const mentionTarget = pageMention ?? standaloneMention;
  const agentName = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const navigate = useNavigate();

  const isDesign = item.kind === "design";
  const originLabel = originText(item.origin);
  const canvasMention = useMemo(() => {
    if (!mentionTarget) return null;
    const label = mentionLabel(item.title);
    return label ? { kind: "canvas" as const, id: item.id, label } : null;
  }, [mentionTarget, item.id, item.title]);

  const onToggleBookmark = () => {
    if (bookmarkBusy) return;
    setBookmarkBusy(true);
    void toggleBookmarkAction({ kind: "canvas", targetId: item.id }, existingBookmark)
      .finally(() => setBookmarkBusy(false));
  };

  const onDelete = () => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    void deleteCanvasAfterConfirm({ id: item.id, title: item.title, workerId: item.workerId })
      .then((deleted) => { if (deleted) onDeleted?.(); })
      .finally(() => setDeleteBusy(false));
  };

  if (compact) {
    return (
      <li data-slot="canvas-row" data-canvas-id={item.id}>
        <button
          type="button"
          data-open-canvas={item.id}
          aria-current={selected ? "true" : undefined}
          onClick={onOpen}
          className={cn(
            "relative flex w-full min-w-0 flex-col gap-1.5 border-b border-border-soft px-3.5 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
            selected
              ? "bg-sel shadow-[inset_2px_0_0_var(--foreground)]"
              : "hover:bg-sel/60"
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              data-slot="canvas-kind"
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium",
                isDesign ? "bg-background/70 text-phase-design" : "bg-background/70 text-status-review"
              )}
            >
              {isDesign ? "Design" : "Report"}
            </span>
            <span data-slot="canvas-title" title={item.title} className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
              {item.title}
            </span>
            {existingBookmark && (
              <Bookmark aria-hidden className="size-3 shrink-0 fill-current text-status-input-fg" />
            )}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-2xs text-faint">
            {item.projectName && (
              <span data-slot="canvas-project" title={item.projectName} className="min-w-0 max-w-[8rem] shrink truncate rounded bg-background/60 px-1.5 py-px font-mono text-2xs text-muted-foreground">
                {item.projectName}
              </span>
            )}
            {originLabel && (
              <span data-slot="canvas-origin" title={originLabel} className="min-w-0 flex-1 truncate">
                {originLabel}
              </span>
            )}
            <time
              dateTime={item.updatedAt}
              title={formatDateTimeTitle(item.updatedAt) || undefined}
              className="num ml-auto shrink-0 whitespace-nowrap"
            >
              {formatRelativeTime(item.updatedAt, now)}
            </time>
          </span>
        </button>
      </li>
    );
  }

  return (
    <li data-slot="canvas-row" data-canvas-id={item.id}>
      <div className="group flex items-center gap-2.5 px-3.5 py-2.5 transition-colors hover:bg-sel max-md:px-3">
        <button
          type="button"
          data-open-canvas={item.id}
          onClick={onOpen}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <span
            aria-hidden
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-md bg-sel",
              isDesign ? "text-phase-design" : "text-status-review"
            )}
          >
            {isDesign ? <LayoutGrid className="size-4" /> : <FileText className="size-4" />}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-2">
              <span data-slot="canvas-title" title={item.title} className="min-w-0 truncate text-sm font-medium text-foreground">
                {item.title}
              </span>
              <span
                data-slot="canvas-kind"
                className={cn(
                  "hidden shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium sm:inline-flex",
                  isDesign ? "bg-sel text-phase-design" : "bg-sel text-status-review"
                )}
              >
                {isDesign ? "Design" : "Report"}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-faint">
              {item.projectName && (
                <span data-slot="canvas-project" title={item.projectName} className="min-w-0 max-w-[10rem] shrink truncate rounded bg-sel px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                  {item.projectName}
                </span>
              )}
              {originLabel && (
                <span data-slot="canvas-origin" title={originLabel} className="min-w-0 shrink-[2] truncate">
                  {originLabel}
                </span>
              )}
            </span>
          </span>
          <time
            dateTime={item.updatedAt}
            title={formatDateTimeTitle(item.updatedAt) || undefined}
            className="num shrink-0 whitespace-nowrap text-xs text-faint"
          >
            {formatRelativeTime(item.updatedAt, now)}
          </time>
        </button>

        <div className="flex shrink-0 items-center gap-0.5 pointer-coarse:gap-1.5">
          <button
            type="button"
            data-slot="canvas-bookmark-btn"
            disabled={bookmarkBusy}
            aria-label={existingBookmark ? "Remove bookmark" : "Bookmark canvas"}
            aria-pressed={Boolean(existingBookmark)}
            title={existingBookmark ? "Remove bookmark" : "Bookmark"}
            onClick={onToggleBookmark}
            className={cn(
              "hit relative inline-flex size-7 shrink-0 items-center justify-center rounded-sm transition-opacity hover:bg-background/60 disabled:opacity-50 pointer-coarse:size-9",
              existingBookmark
                ? "text-status-input-fg opacity-100"
                : "text-faint opacity-0 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100"
            )}
          >
            <Bookmark aria-hidden className={cn("size-3.5", existingBookmark && "fill-current")} />
          </button>

          {mentionTarget && canvasMention && (
            <button
              type="button"
              data-slot="canvas-mention-btn"
              aria-label={`Mention ${item.title}`}
              title={`Mention in ${agentName}`}
              onClick={() => mentionTarget.insert(canvasMention)}
              className="hidden size-7 shrink-0 items-center justify-center rounded-sm text-faint opacity-0 transition-opacity hover:bg-background/60 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 pointer-fine:sm:inline-flex"
            >
              <AtSign aria-hidden className="size-3.5" />
            </button>
          )}

          {item.originPath && (
            <NavButton
              to={item.originPath}
              data-slot="canvas-origin-link"
              aria-label="Open source conversation"
              title={originLabel ? `Open ${originLabel}` : "Open source conversation"}
              className="hidden size-7 shrink-0 items-center justify-center rounded-sm text-faint opacity-0 transition-opacity hover:bg-background/60 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 pointer-fine:sm:inline-flex"
            >
              <MessageSquare aria-hidden className="size-3.5" />
            </NavButton>
          )}

          <button
            type="button"
            data-slot="canvas-delete-btn"
            disabled={deleteBusy}
            aria-label={`Delete ${item.title}`}
            title="Delete canvas"
            onClick={onDelete}
            className="hidden size-7 shrink-0 items-center justify-center rounded-sm text-faint opacity-0 transition-opacity hover:bg-background/60 hover:text-destructive group-hover:opacity-100 group-focus-within:opacity-100 disabled:opacity-50 pointer-fine:sm:inline-flex"
          >
            <Trash2 aria-hidden className="size-3.5" />
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-slot="canvas-more-btn"
                aria-label={`Actions for ${item.title}`}
                className="hit relative inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-faint transition-colors hover:bg-background/60 hover:text-foreground pointer-coarse:size-9 pointer-fine:sm:hidden"
              >
                <MoreHorizontal aria-hidden className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {mentionTarget && canvasMention && (
                <DropdownMenuItem onSelect={() => mentionTarget.insert(canvasMention)}>
                  <AtSign aria-hidden className="size-3.5" />
                  Mention
                </DropdownMenuItem>
              )}
              {item.originPath && (
                <DropdownMenuItem onSelect={() => { navigate(item.originPath!); }}>
                  <MessageSquare aria-hidden className="size-3.5" />
                  Open source conversation
                </DropdownMenuItem>
              )}
              <DropdownMenuItem variant="destructive" disabled={deleteBusy} onSelect={onDelete}>
                <Trash2 aria-hidden className="size-3.5" />
                Delete canvas
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </li>
  );
}

import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Brain, Search, X } from "lucide-react";
import type { MemoryEntriesResponse, MemoryEntryDto, MemoryStatsResponse } from "@shared/api-contracts";
import { MEMORY_ENTRY_SORTS } from "@shared/api-contracts";
import { Button } from "@/components/ui/button";
import { SimpleSelect } from "@/components/ui/select";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { formatRelativeTime } from "@/lib/format";
import { useElementWidth } from "@/hooks/useElementWidth";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { EntryLine, MemoryDetailDialog, MemoryEntryDetailPanel } from "./MemoryEntryDetail";
import { MemoryFilterBar, MemoryFilterMenu } from "./MemoryFilterControls";
import { entryReason, projectNameResolver } from "./memory-entry";
import {
  DEFAULT_FILTERS,
  SORT_LABEL,
  activeChips,
  entriesQuery,
  type MemoryFilters
} from "./memory-filters";
import { errorText } from "@shared/error-text";
import { InlineError, LoadingLine } from "@/components/ViewState";

const PAGE_SIZE = 50;
/** Matches Memory → Skills' `@min-[48rem]` (768px) container split breakpoint. */
const SPLIT_MIN_WIDTH_PX = 768;

/**
 * The one list surface. Everything that narrows it lives in the URL, so the
 * Overview's figures can link straight to a filtered view and a shared link
 * shows what the sender was looking at.
 */
export function BrowseView({
  filters,
  setFilters,
  stats,
  refreshKey = 0,
  onLoadingChange
}: {
  filters: MemoryFilters;
  setFilters: (next: MemoryFilters) => void;
  stats: MemoryStatsResponse | null;
  refreshKey?: number;
  onLoadingChange?: (loading: boolean) => void;
}) {
  const [entries, setEntries] = useState<MemoryEntryDto[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [appending, setAppending] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const requestKey = `${JSON.stringify(filters)}:${refreshKey}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  // The last read that failed, and which: the list itself, or its next page.
  const [failure, setFailure] = useState<{ message: string; mode: "replace" | "append" } | null>(null);
  const splitListScrollRef = useRef<HTMLDivElement | null>(null);
  const entriesRef = useRef<MemoryEntryDto[]>([]);
  const loadingRef = useRef(false);
  const appendingRef = useRef(false);
  const appendAbortRef = useRef<AbortController | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialogEntry, setDialogEntry] = useState<MemoryEntryDto | null>(null);
  const [hostRef, hostWidth] = useElementWidth<HTMLDivElement>();
  const viewportSplit = useMediaQuery("(min-width: 960px)");
  const isSplit = hostWidth > 0 ? hostWidth >= SPLIT_MIN_WIDTH_PX : viewportSplit;
  // Release narrow-mode modal state when entering the split workbench so
  // narrowing the viewport later never reopens a stale memory dialog.
  if (isSplit && dialogEntry !== null) {
    setDialogEntry(null);
  }
  const [draftQuery, setDraftQuery] = useState(filters.q);
  const [committedQuery, setCommittedQuery] = useState(filters.q);

  // The box holds an uncommitted draft, but a doorway or the back button can
  // change the committed query underneath it. Adjusted during render rather
  // than in an effect — an effect would set state after the commit and render
  // one frame of the stale term.
  if (filters.q !== committedQuery) {
    setCommittedQuery(filters.q);
    setDraftQuery(filters.q);
  }

  // Keep the latest filters & setter in a ref so the debounced search commits
  // onto whatever scope/type/source was chosen while the user typed.
  const latest = useRef({ filters, setFilters });
  useEffect(() => {
    latest.current = { filters, setFilters };
  }, [filters, setFilters]);

  const debounceRef = useRef<number | null>(null);
  const cancelDebounce = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  }, []);

  useEffect(() => {
    cancelDebounce();
    if (draftQuery === latest.current.filters.q) return;
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      if (latest.current.filters.q !== draftQuery) {
        latest.current.setFilters({ ...latest.current.filters, q: draftQuery });
      }
    }, 250);
    return cancelDebounce;
  }, [draftQuery, cancelDebounce]);

  // Only the newest read may change the list, its failure or the loading
  // flags: a Retry or a next page carries no abort signal, and one still on
  // its way when the filters change answers for filters no longer shown.
  const readSeq = useRef(0);
  const load = useCallback(
    async (nextOffset: number, mode: "replace" | "append", signal?: AbortSignal) => {
      if (mode === "replace") {
        appendAbortRef.current?.abort();
        appendAbortRef.current = null;
        setExhausted(false);
      }
      const seq = ++readSeq.current;
      if (mode === "replace") {
        loadingRef.current = true;
        appendingRef.current = false;
        setLoading(true);
        setAppending(false);
      } else {
        appendingRef.current = true;
        setAppending(true);
      }
      setFailure(null);
      try {
        const params = entriesQuery(filters, { limit: PAGE_SIZE, offset: nextOffset });
        const res = await fetch(api.memoryEntries(params), { signal });
        const payload = await readJson<MemoryEntriesResponse>(res);
        if (seq !== readSeq.current) return;
        setTotal(payload.total);
        setOffset(nextOffset);
        if (mode === "append") {
          const seen = new Set(entriesRef.current.map((e) => e.id));
          const fresh = payload.entries.filter((e) => !seen.has(e.id));
          const nextEntries = fresh.length > 0 ? [...entriesRef.current, ...fresh] : entriesRef.current;
          entriesRef.current = nextEntries;
          setEntries(nextEntries);
          if (payload.entries.length === 0 || fresh.length === 0) {
            setExhausted(true);
          }
        } else {
          entriesRef.current = payload.entries;
          setEntries(payload.entries);
          setLoadedKey(requestKey);
        }
        setFailure(null);
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || seq !== readSeq.current) return;
        setFailure({ message: errorText(err), mode });
        // The rows on screen were read under other filters: none of them is
        // an answer to this one.
        if (mode === "replace") {
          entriesRef.current = [];
          setEntries([]);
          setTotal(0);
          setLoadedKey(requestKey);
        }
      } finally {
        if (seq === readSeq.current) {
          loadingRef.current = false;
          appendingRef.current = false;
          setLoading(false);
          setAppending(false);
        }
      }
    },
    [filters, requestKey]
  );

  useEffect(() => () => {
    appendAbortRef.current?.abort();
  }, []);

  // Deferred by a zero timer, matching the rest of this page: calling load
  // straight from the effect sets loading state during the commit.
  useEffect(() => {
    appendAbortRef.current?.abort();
    appendAbortRef.current = null;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(0, "replace", controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // `refreshKey`: a read asked for again (Refresh) under the same filters.
  }, [load, refreshKey]);

  useEffect(() => {
    onLoadingChange?.(loading);
    return () => {
      onLoadingChange?.(false);
    };
  }, [loading, onLoadingChange]);

  // The one lookup every memory view uses: it also names projects whose
  // memories are all archived, which byProject (live counts) does not list.
  const resolveProject = useMemo(() => projectNameResolver(stats), [stats]);
  const chips = activeChips(filters, {
    project: filters.projectId ? resolveProject(filters.projectId) : undefined
  });
  const matchesCurrentRequest = loadedKey === requestKey;
  const hasMore = matchesCurrentRequest && entries.length < total && !exhausted;
  const loadMore = useCallback(() => {
    if (!hasMore || loadingRef.current || appendingRef.current) return;
    appendAbortRef.current?.abort();
    const controller = new AbortController();
    appendAbortRef.current = controller;
    void load(offset + PAGE_SIZE, "append", controller.signal);
  }, [hasMore, load, offset]);
  const loadMoreSentinelRef = useInfiniteScroll({
    enabled: hasMore && !loading && !appending && failure === null,
    onLoadMore: loadMore,
    rootRef: isSplit ? splitListScrollRef : undefined,
    rootKey: isSplit
  });
  const narrowed = chips.length > 0 || filters.q.trim().length > 0;
  const clearAll = useCallback(() => {
    cancelDebounce();
    setDraftQuery("");
    setFilters({ ...DEFAULT_FILTERS });
  }, [cancelDebounce, setFilters]);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (!searchRef.current) return;
      event.preventDefault();
      searchRef.current.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const activeSplitEntry = isSplit ? (entries.find((e) => e.id === selectedId) ?? entries[0] ?? null) : null;

  const handleSelectEntry = useCallback((entry: MemoryEntryDto) => {
    setSelectedId(entry.id);
    if (!isSplit) setDialogEntry(entry);
  }, [isSplit]);

  const handleListKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!isSplit || entries.length === 0) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const currentIndex = entries.findIndex((e) => e.id === activeSplitEntry?.id);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = currentIndex === -1
      ? 0
      : (currentIndex + delta + entries.length) % entries.length;
    const nextEntry = entries[nextIndex];
    if (!nextEntry) return;
    setSelectedId(nextEntry.id);
    const rowButton = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-memory-id]")]
      .find((el) => el.dataset.memoryId === nextEntry.id);
    rowButton?.focus();
    rowButton?.scrollIntoView?.({ block: "nearest" });
  }, [activeSplitEntry?.id, entries, isSplit]);

  const filterControlProps = {
    filters,
    stats,
    resolveProject,
    onChange: setFilters,
    onClearAll: clearAll
  };

  return (
    <div ref={hostRef} className="flex flex-col gap-3">
      <div
        data-slot="memory-filters"
        className="flex flex-wrap items-center gap-2 pointer-coarse:gap-y-3"
      >
        <MemoryFilterMenu {...filterControlProps} />

        {failure?.mode !== "replace" && (
          <span data-slot="memory-count" className="num text-xs text-faint">
            {loading
              ? "Loading…"
              : `${total.toLocaleString()} ${total === 1 ? "memory" : "memories"}${entries.length > 0 && entries.length < total ? ` · showing ${entries.length}` : ""}`}
          </span>
        )}

        <span className="flex-1" />

        <SimpleSelect
          aria-label="Sort"
          className="h-8 w-40 shrink-0 px-2 text-xs pointer-coarse:h-10"
          value={filters.sort}
          options={MEMORY_ENTRY_SORTS.map((v) => ({ value: v, label: SORT_LABEL[v] }))}
          onValueChange={(sort) => setFilters({ ...filters, sort: sort as MemoryFilters["sort"] })}
        />

        <form
          className="relative flex w-56 items-center @max-[34rem]:order-last @max-[34rem]:w-full @max-[34rem]:basis-full"
          onSubmit={(event) => {
            event.preventDefault();
            cancelDebounce();
            if (filters.q !== draftQuery) setFilters({ ...filters, q: draftQuery });
          }}
        >
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-faint" aria-hidden />
          <input
            ref={searchRef}
            type="search"
            value={draftQuery}
            aria-label="Search memories"
            placeholder="Search memories…"
            className="h-8 w-full rounded-md border border-border-soft bg-panel pl-8 pr-7 text-xs outline-none transition-colors placeholder:text-faint focus:border-ring pointer-coarse:h-10 pointer-coarse:pr-9 [&::-webkit-search-cancel-button]:hidden"
            onChange={(event) => setDraftQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape" && draftQuery) {
                event.preventDefault();
                cancelDebounce();
                setDraftQuery("");
                if (filters.q !== "") setFilters({ ...filters, q: "" });
              }
            }}
          />
          {draftQuery ? (
            <button
              type="button"
              aria-label="Clear search"
              className="hit absolute right-2 inline-flex size-5 items-center justify-center rounded-xs text-faint hover:bg-sel hover:text-foreground"
              onClick={() => {
                cancelDebounce();
                setDraftQuery("");
                if (filters.q !== "") setFilters({ ...filters, q: "" });
                searchRef.current?.focus();
              }}
            >
              <X className="h-3 w-3" />
            </button>
          ) : (
            <kbd aria-hidden className="pointer-events-none absolute right-2 hidden rounded border border-border-soft bg-background px-1 font-mono text-[10px] text-faint sm:inline">/</kbd>
          )}
        </form>
      </div>

      <MemoryFilterBar {...filterControlProps} />

      {failure?.mode === "replace" ? (
        // Said alone: a count or "No memories match" beside it would claim
        // the list was read.
        <InlineError detail={failure.message} onRetry={() => void load(0, "replace")}>
          Couldn't load memories.
        </InlineError>
      ) : (
        <>
          {isSplit && entries.length > 0 ? (
            <div
              data-slot="memory-browse-workbench"
              className="grid min-h-[min(560px,max(360px,calc(100dvh-16rem)))] min-w-0 grid-cols-1 overflow-hidden rounded-lg border border-border bg-background @min-[48rem]:grid-cols-[320px_minmax(0,1fr)] @min-[60rem]:grid-cols-[360px_minmax(0,1fr)]"
            >
              <div
                data-slot="memory-browse-list"
                className="flex min-h-0 min-w-0 flex-col border-b border-border bg-sidebar @min-[48rem]:max-h-[max(360px,calc(100dvh-16rem))] @min-[48rem]:border-r @min-[48rem]:border-b-0"
              >
                <div
                  ref={splitListScrollRef}
                  onKeyDown={handleListKeyDown}
                  className={cn(
                    "min-h-0 flex-1 divide-y divide-border-soft overflow-y-auto transition-opacity",
                    loading && "opacity-60"
                  )}
                >
                  {entries.map((entry) => (
                    <EntryRow
                      key={entry.id}
                      entry={entry}
                      sort={filters.sort}
                      selected={activeSplitEntry?.id === entry.id}
                      resolveProject={resolveProject}
                      onSelect={handleSelectEntry}
                    />
                  ))}
                  {hasMore && failure?.mode === "append" && (
                    <div className="p-3">
                      <InlineError detail={failure.message} onRetry={loadMore}>
                        Couldn't load more memories.
                      </InlineError>
                    </div>
                  )}
                  {hasMore && failure?.mode !== "append" && (
                    <div ref={loadMoreSentinelRef} className="flex justify-center p-3">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={appending || loading}
                        onClick={loadMore}
                      >
                        {appending ? "Loading…" : `Load ${Math.min(PAGE_SIZE, total - entries.length)} more`}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
              <div
                data-slot="memory-browse-detail"
                className="flex min-h-0 min-w-0 flex-col @min-[48rem]:max-h-[max(360px,calc(100dvh-16rem))]"
              >
                {activeSplitEntry && (
                  <MemoryEntryDetailPanel
                    key={activeSplitEntry.id}
                    entry={activeSplitEntry}
                    refreshKey={refreshKey}
                    resolveProject={resolveProject}
                  />
                )}
              </div>
            </div>
          ) : (
            <EntryList
              entries={entries}
              sort={filters.sort}
              loading={loading}
              narrowed={narrowed}
              onClearFilters={chips.length === 0 && narrowed ? clearAll : undefined}
              resolveProject={resolveProject}
              onSelect={handleSelectEntry}
            />
          )}
        </>
      )}

      {!isSplit && hasMore && failure?.mode === "append" && (
        <InlineError detail={failure.message} onRetry={loadMore}>
          Couldn't load more memories.
        </InlineError>
      )}
      {!isSplit && hasMore && failure?.mode !== "append" && (
        <div ref={loadMoreSentinelRef} className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            // Not while the list itself is being read: a page past rows
            // about to be replaced would supersede the read that replaces them.
            disabled={appending || loading}
            onClick={loadMore}
          >
            {appending ? "Loading…" : `Load ${Math.min(PAGE_SIZE, total - entries.length)} more`}
          </Button>
        </div>
      )}

      <MemoryDetailDialog
        entry={dialogEntry}
        open={!isSplit && dialogEntry !== null}
        onOpenChange={(open) => !open && setDialogEntry(null)}
        resolveProject={resolveProject}
      />
    </div>
  );
}

function EntryList({
  entries,
  sort,
  loading,
  narrowed,
  onClearFilters,
  resolveProject,
  onSelect
}: {
  entries: MemoryEntryDto[];
  sort: MemoryFilters["sort"];
  loading: boolean;
  narrowed: boolean;
  onClearFilters?: () => void;
  resolveProject: (projectId: string) => string | undefined;
  onSelect: (entry: MemoryEntryDto) => void;
}) {
  if (loading && entries.length === 0) return <LoadingLine />;
  if (entries.length === 0) {
    return (
      <div className="py-16 text-center">
        <Brain className="mx-auto h-8 w-8 text-chrome/50" aria-hidden />
        <p className="mt-3 text-sm text-muted-foreground">
          {narrowed ? "No memories match these filters." : "No memories yet."}
        </p>
        {onClearFilters && (
          <button
            type="button"
            onClick={onClearFilters}
            className="hit relative mt-3 text-xs text-chrome underline underline-offset-2 hover:text-foreground"
          >
            Clear filters
          </button>
        )}
      </div>
    );
  }
  return (
    <div
      className={cn(
        "divide-y divide-border-soft overflow-hidden rounded-lg border border-border-soft bg-panel transition-opacity",
        loading && "opacity-60"
      )}
    >
      {entries.map((entry) => (
        <EntryRow
          key={entry.id}
          entry={entry}
          sort={sort}
          resolveProject={resolveProject}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

const EntryRow = memo(function EntryRow({
  entry,
  sort,
  selected = false,
  resolveProject,
  onSelect
}: {
  entry: MemoryEntryDto;
  sort: MemoryFilters["sort"];
  selected?: boolean;
  resolveProject: (projectId: string) => string | undefined;
  onSelect: (entry: MemoryEntryDto) => void;
}) {
  const reason = entryReason(entry);
  const displayAt = sort === "recent" ? entry.updatedAt : entry.createdAt;
  return (
    <button
      type="button"
      data-memory-id={entry.id}
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(entry)}
      className={cn(
        "relative flex w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
        selected
          ? "bg-sel before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-primary"
          : "hover:bg-sel"
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-2xs text-chrome">
        <EntryLine entry={entry} resolveProject={resolveProject} compact />
        <span className="num ml-auto shrink-0 text-faint">
          {formatRelativeTime(displayAt)}
        </span>
      </div>
      <div className="line-clamp-2 break-words text-[13px] leading-relaxed text-foreground/90">
        {plainMemoryPreview(entry.content)}
      </div>
      {reason && <div className="line-clamp-1 text-2xs italic text-faint">{reason}</div>}
    </button>
  );
});

/** Lightweight plain-text preview for 2-line memory list rows so rendering a
 *  50-row page avoids running full Markdown AST parsing on every row; clicking
 *  a row still renders rich MarkdownView in the detail panel/dialog. */
function plainMemoryPreview(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,;:!?)]|$)/g, "$1$2")
    .replace(/(^|\s)_([^_\n]+)_(?=\s|[.,;:!?)]|$)/g, "$1$2")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

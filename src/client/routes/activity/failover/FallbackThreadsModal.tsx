import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Loader2, RotateCcw, Search, X } from "lucide-react";
import type { StickyFallbackThreadDto } from "@shared/api-contracts";
import { NavButton } from "@/components/NavButton";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/useIsMobile";
import { formatDateTimeTitle } from "@/lib/format";
import { cn } from "@/lib/utils";
import { formatStickySince, groupStickyByTarget, hrefForLink } from "./failover-helpers";

interface FallbackThreadsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stickyThreads: readonly StickyFallbackThreadDto[];
  /** Target fallback model ref to pre-select when opening (`""` for all models). */
  initialModelRef: string;
  nowMs: number;
  resettingThreadId: string | null;
  resettingBatch: boolean;
  onResetOne: (item: StickyFallbackThreadDto) => void;
  onResetMany: (items: readonly StickyFallbackThreadDto[]) => void;
  /** Returns the control that should regain keyboard focus when the modal closes. */
  returnFocus?: () => HTMLElement | null;
}

export function FallbackThreadsModal({
  open,
  onOpenChange,
  stickyThreads,
  initialModelRef,
  nowMs,
  resettingThreadId,
  resettingBatch,
  onResetOne,
  onResetMany,
  returnFocus
}: FallbackThreadsModalProps) {
  const isMobile = useIsMobile();
  const [selectedModelRef, setSelectedModelRef] = useState(initialModelRef);
  const [query, setQuery] = useState("");
  const navigatedRef = useRef(false);

  // Sync model filter and reset search query each time the modal opens or initial target changes.
  const [prevSyncKey, setPrevSyncKey] = useState("");
  const syncKey = open ? `open:${initialModelRef}` : "closed";
  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (open) {
      setSelectedModelRef(initialModelRef);
      setQuery("");
    }
  }

  useEffect(() => {
    if (open) navigatedRef.current = false;
  }, [open, initialModelRef]);

  // Close automatically once every fallback thread has been cleared.
  useEffect(() => {
    if (open && stickyThreads.length === 0) {
      onOpenChange(false);
    }
  }, [open, stickyThreads.length, onOpenChange]);

  const allGroups = useMemo(() => groupStickyByTarget(stickyThreads), [stickyThreads]);
  const effectiveModelRef =
    selectedModelRef && allGroups.some((g) => g.toRef === selectedModelRef)
      ? selectedModelRef
      : "";

  const byModel = useMemo(
    () => (effectiveModelRef ? stickyThreads.filter((s) => s.toRef === effectiveModelRef) : stickyThreads),
    [stickyThreads, effectiveModelRef]
  );

  const trimmedQuery = query.trim();
  const filtered = useMemo(() => {
    if (!trimmedQuery) return byModel;
    const needle = trimmedQuery.toLowerCase();
    return byModel.filter((s) =>
      `${s.title} ${s.toLabel} ${s.fromLabel ?? ""} ${s.reason ?? ""}`.toLowerCase().includes(needle)
    );
  }, [byModel, trimmedQuery]);

  const filteredGroups = useMemo(() => groupStickyByTarget(filtered), [filtered]);
  const singleModelView = Boolean(effectiveModelRef) || allGroups.length === 1;
  const activeGroup = singleModelView
    ? (allGroups.find((g) => g.toRef === effectiveModelRef) ?? allGroups[0] ?? null)
    : null;
  const activeAllSameFrom = activeGroup
    ? activeGroup.items.every((item) => item.fromLabel && item.fromLabel === activeGroup.items[0]?.fromLabel)
    : false;

  const isBusy = resettingBatch || resettingThreadId !== null;

  const bulkAction = useMemo(() => {
    if (filtered.length === 0) return null;
    if (trimmedQuery && filtered.length < byModel.length) {
      return {
        label: `Reset ${filtered.length} matching`,
        items: filtered
      };
    }
    if (effectiveModelRef) {
      return {
        label: `Reset ${byModel.length} on this model`,
        items: byModel
      };
    }
    return {
      label: `Reset all (${stickyThreads.length})`,
      items: stickyThreads
    };
  }, [filtered, trimmedQuery, byModel, effectiveModelRef, stickyThreads]);

  const footMeta = trimmedQuery
    ? `Showing ${filtered.length} of ${byModel.length}`
    : effectiveModelRef
      ? `${byModel.length} of ${stickyThreads.length} total`
      : `${stickyThreads.length} ${stickyThreads.length === 1 ? "thread" : "threads"} across ${allGroups.length} ${allGroups.length === 1 ? "model" : "models"}`;

  const renderThreadRow = (item: StickyFallbackThreadDto, showFrom: boolean) => {
    const href = hrefForLink(item.link);
    const sinceText = formatStickySince(item.updatedAt, nowMs);
    const sinceTitle = formatDateTimeTitle(item.updatedAt);
    const rowResetting = resettingBatch || resettingThreadId === item.threadId;

    return (
      <div
        key={item.threadId}
        data-slot="failover-modal-row"
        className="group/row flex items-center justify-between gap-3 border-t border-border-soft px-4 py-2.5 transition-colors first:border-t-0 hover:bg-sel/45"
      >
        <div className="min-w-0 flex-1">
          {href ? (
            <NavButton
              to={href}
              onClick={() => {
                navigatedRef.current = true;
                onOpenChange(false);
              }}
              className="inline-flex max-w-full items-center gap-1 text-left text-xs font-medium text-foreground hover:underline"
            >
              <span className="truncate">{item.title}</span>
              <ArrowUpRight
                className="size-3 shrink-0 text-faint opacity-0 transition-opacity group-hover/row:opacity-100"
                aria-hidden="true"
              />
            </NavButton>
          ) : (
            <div className="truncate text-xs font-medium text-foreground">{item.title}</div>
          )}
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-faint">
            {sinceText && (
              <time className="tabular-nums" dateTime={item.updatedAt} title={sinceTitle}>
                {sinceText}
              </time>
            )}
            {item.reason && (
              <>
                {sinceText && <span aria-hidden="true">·</span>}
                <span>{item.reason}</span>
              </>
            )}
            {showFrom && item.fromLabel && (
              <>
                {(sinceText || item.reason) && <span aria-hidden="true">·</span>}
                <span className="break-words [overflow-wrap:anywhere]">
                  from <span className="font-mono">{item.fromLabel}</span>
                </span>
              </>
            )}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-slot="failover-modal-reset"
          aria-label={rowResetting ? `Resetting ${item.title}` : `Reset ${item.title} to Default`}
          title="Reset to Default"
          disabled={isBusy}
          onClick={() => onResetOne(item)}
          className="text-faint group-hover/row:text-muted-foreground hover:text-foreground"
        >
          {rowResetting
            ? <Loader2 className="animate-spin" aria-hidden="true" />
            : <RotateCcw aria-hidden="true" />}
        </Button>
      </div>
    );
  };

  const controlsAndList = (
    <>
      <div className="flex shrink-0 flex-col gap-2 border-b border-border-soft px-4 pb-3">
        <div className="relative flex items-center">
          <Search
            className="pointer-events-none absolute left-2.5 size-3.5 text-faint"
            aria-hidden="true"
          />
          <input
            type="text"
            aria-label="Filter fallback threads"
            data-slot="failover-modal-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by thread title or reason…"
            className="h-8 w-full rounded-[7px] border border-field-border bg-field-bg pr-7 pl-8 text-xs text-foreground shadow-field placeholder:text-faint outline-none transition-[border-color,box-shadow] focus:border-ring focus:ring-2 focus:ring-ring/25 pointer-coarse:h-9"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
              className="hit absolute right-1.5 flex size-5 items-center justify-center rounded text-faint transition-colors hover:bg-sel hover:text-foreground"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          )}
        </div>
        {allGroups.length > 1 && (
          <div
            role="group"
            aria-label="Filter by fallback model"
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              type="button"
              data-slot="failover-modal-model-pill"
              aria-pressed={effectiveModelRef === ""}
              onClick={() => setSelectedModelRef("")}
              className={cn(
                "hit relative inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-2xs font-medium transition-colors",
                effectiveModelRef === ""
                  ? "border-seg-thumb-border bg-seg-thumb text-foreground shadow-seg-thumb"
                  : "border-border-soft bg-sel/35 text-muted-foreground hover:border-border hover:text-foreground"
              )}
            >
              <span>All</span>
              <span className="tabular-nums text-faint">{stickyThreads.length}</span>
            </button>
            {allGroups.map((group) => {
              const active = effectiveModelRef === group.toRef;
              return (
                <button
                  key={group.toRef}
                  type="button"
                  data-slot="failover-modal-model-pill"
                  aria-pressed={active}
                  title={group.toLabel}
                  onClick={() => setSelectedModelRef(group.toRef)}
                  className={cn(
                    "hit relative inline-flex h-6 max-w-full items-center gap-1.5 rounded-md border px-2 font-mono text-2xs transition-colors",
                    active
                      ? "border-seg-thumb-border bg-seg-thumb text-foreground shadow-seg-thumb"
                      : "border-border-soft bg-sel/35 text-muted-foreground hover:border-border hover:text-foreground"
                  )}
                >
                  <span className="max-w-52 truncate">{group.toLabel}</span>
                  <span className="font-sans tabular-nums text-faint">{group.items.length}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {singleModelView && activeGroup && (
        <div
          data-slot="failover-modal-context"
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border-soft bg-background px-4 py-2 text-2xs text-muted-foreground"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-amber" aria-hidden="true" />
          <span className="break-words [overflow-wrap:anywhere] font-mono font-semibold text-foreground">
            {activeGroup.toLabel}
          </span>
          {activeAllSameFrom && activeGroup.items[0]?.fromLabel && (
            <span className="text-faint">
              ← <span className="font-mono">{activeGroup.items[0].fromLabel}</span>
            </span>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-faint">
            No threads match “{trimmedQuery}”
            {activeGroup && effectiveModelRef ? (
              <>
                {" "}
                on <span className="font-mono">{activeGroup.toLabel}</span>
              </>
            ) : null}
            .
          </div>
        ) : singleModelView ? (
          filtered.map((item) => renderThreadRow(item, !activeAllSameFrom))
        ) : (
          filteredGroups.map((group) => {
            const sameFrom = group.items.every(
              (item) => item.fromLabel && item.fromLabel === group.items[0]?.fromLabel
            );
            return (
              <div key={group.toRef} className="border-t border-border-soft first:border-t-0">
                <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-border-soft bg-background px-4 py-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="size-1.5 shrink-0 rounded-full bg-amber" aria-hidden="true" />
                    <span className="break-words [overflow-wrap:anywhere] font-mono text-2xs font-semibold text-foreground">
                      {group.toLabel}
                    </span>
                    <span className="inline-flex items-center rounded border border-border-soft bg-sel/40 px-1.5 py-0.5 text-[10.5px] tabular-nums text-muted-foreground">
                      {group.items.length}
                    </span>
                    {sameFrom && group.items[0]?.fromLabel && (
                      <span className="text-2xs text-faint">
                        ← <span className="font-mono">{group.items[0].fromLabel}</span>
                      </span>
                    )}
                  </div>
                  {group.items.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={isBusy}
                      onClick={() => onResetMany(group.items)}
                    >
                      Reset {group.items.length}
                    </Button>
                  )}
                </div>
                {group.items.map((item) => renderThreadRow(item, !sameFrom))}
              </div>
            );
          })
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border-soft bg-background px-4 py-2.5">
        <span className="text-2xs tabular-nums text-faint">{footMeta}</span>
        {bulkAction && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-slot="failover-modal-bulk-reset"
            disabled={isBusy}
            onClick={() => onResetMany(bulkAction.items)}
          >
            {resettingBatch ? "Resetting…" : bulkAction.label}
          </Button>
        )}
      </div>
    </>
  );

  if (isMobile) {
    return (
      <BottomSheet
        open={open}
        onOpenChange={onOpenChange}
        fullOnly
        slot="failover-inspect-modal"
        returnFocus={() => (navigatedRef.current ? null : returnFocus?.() ?? null)}
        header={
          <div className="flex shrink-0 items-start justify-between gap-3 px-4 pt-1 pb-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <BottomSheetTitle className="text-sm font-semibold">Threads on fallback</BottomSheetTitle>
                <span className="inline-flex items-center rounded border border-border-soft bg-sel/45 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-muted-foreground">
                  {stickyThreads.length}
                </span>
              </div>
              <p className="mt-0.5 text-2xs text-faint">
                Stays on fallback until compacted or reset to default route
              </p>
            </div>
            <BottomSheetClose
              aria-label="Close"
              className="flex size-10 shrink-0 items-center justify-center rounded-md text-chrome transition-colors hover:bg-sel hover:text-foreground"
            >
              <X className="size-4" aria-hidden="true" />
            </BottomSheetClose>
          </div>
        }
        bodyClassName="flex flex-col overflow-hidden p-0"
      >
        <div data-vaul-no-drag className="flex min-h-0 flex-1 flex-col">
          {controlsAndList}
        </div>
      </BottomSheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-slot="failover-inspect-modal"
        showCloseButton={false}
        onCloseAutoFocus={(event) => {
          if (navigatedRef.current) return;
          const target = returnFocus?.();
          if (target?.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
        className="flex max-h-[min(36rem,calc(100dvh-3rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[36rem]"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 px-4 pt-3.5 pb-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <DialogTitle className="text-[13.5px] font-semibold leading-snug">
                Threads on fallback
              </DialogTitle>
              <span className="inline-flex items-center rounded border border-border-soft bg-sel/45 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-muted-foreground">
                {stickyThreads.length}
              </span>
            </div>
            <DialogDescription className="mt-0.5 text-2xs text-faint">
              Stays on fallback until compacted or reset to default route
            </DialogDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close"
            onClick={() => onOpenChange(false)}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
        {controlsAndList}
      </DialogContent>
    </Dialog>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { Command } from "cmdk";
import { ArrowLeft, Check, ChevronDown, ChevronRight, Plus, Search, X } from "lucide-react";
import type { MemoryStatsResponse } from "@shared/api-contracts";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import {
  DEFAULT_FILTERS,
  SOURCE_FILTERS,
  TYPE_FILTERS,
  scopeOptions,
  type MemoryFilters,
  type SourceFilter,
  type TypeFilter
} from "./memory-filters";

export type MemoryFilterField = "scope" | "type" | "source";

interface FilterFieldMeta {
  key: MemoryFilterField;
  label: string;
  hint: string;
}

const FILTER_FIELDS: readonly FilterFieldMeta[] = [
  {
    key: "scope",
    label: "Scope",
    hint: "User-wide or scoped to a single project."
  },
  {
    key: "type",
    label: "Type",
    hint: "How agents treat this memory."
  },
  {
    key: "source",
    label: "Source",
    hint: "Where this memory originated."
  }
];

const TYPE_OPTION_LABEL: Record<TypeFilter, string> = {
  all: "Any type",
  preference: "Preferences",
  knowledge: "Knowledge"
};

const SOURCE_OPTION_LABEL: Record<SourceFilter, string> = {
  all: "Any source",
  user: "Said by you",
  agent: "Agent",
  extraction: "Extracted"
};

const HOVER_DELAY_MS = 140;
/** Minimum horizontal space from the trigger's left edge needed to render the
 *  224px menu + 8px gap + 288px side flyout + 8px viewport margin side-by-side. */
const SIDE_FLYOUT_MIN_SPACE_PX = 528;

export interface MemoryFilterControlsProps {
  filters: MemoryFilters;
  stats: MemoryStatsResponse | null;
  resolveProject: (projectId: string) => string | undefined;
  onChange: (next: MemoryFilters) => void;
  onClearAll: () => void;
}

interface ActiveMemoryFilterPill {
  key: MemoryFilterField;
  label: string;
  value: string;
  mono: boolean;
  removeLabel: string;
  remove: () => void;
}

function scopePreview(
  filters: MemoryFilters,
  resolveProject: (projectId: string) => string | undefined
): string {
  if (filters.projectId) return resolveProject(filters.projectId) ?? filters.projectId;
  if (filters.scope === "user") return "Yours";
  if (filters.scope === "project") return "Any project";
  return "";
}

function fieldPreviewValue(
  field: MemoryFilterField,
  filters: MemoryFilters,
  resolveProject: (projectId: string) => string | undefined
): string {
  switch (field) {
    case "scope":
      return scopePreview(filters, resolveProject);
    case "type":
      return filters.type === "all" ? "" : TYPE_OPTION_LABEL[filters.type];
    case "source":
      return filters.source === "all" ? "" : SOURCE_OPTION_LABEL[filters.source];
  }
}

function buildActiveMemoryPills(props: MemoryFilterControlsProps): ActiveMemoryFilterPill[] {
  const { filters, resolveProject, onChange } = props;
  const pills: ActiveMemoryFilterPill[] = [];
  const scopeVal = scopePreview(filters, resolveProject);
  if (scopeVal) {
    pills.push({
      key: "scope",
      label: "Scope",
      value: scopeVal,
      mono: Boolean(filters.projectId),
      removeLabel: "Remove Scope filter",
      remove: () => onChange({ ...filters, scope: DEFAULT_FILTERS.scope, projectId: "" })
    });
  }
  if (filters.type !== "all") {
    pills.push({
      key: "type",
      label: "Type",
      value: TYPE_OPTION_LABEL[filters.type],
      mono: false,
      removeLabel: "Remove Type filter",
      remove: () => onChange({ ...filters, type: DEFAULT_FILTERS.type })
    });
  }
  if (filters.source !== "all") {
    pills.push({
      key: "source",
      label: "Source",
      value: SOURCE_OPTION_LABEL[filters.source],
      mono: false,
      removeLabel: "Remove Source filter",
      remove: () => onChange({ ...filters, source: DEFAULT_FILTERS.source })
    });
  }
  return pills;
}

function isImeEscape(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

/**
 * Nova-inspired `+ Filter` cascading trigger for Memory → Browse:
 * - Desktop (>= 768px): popover field list (Scope / Type / Source) + independent
 *   right-side flyout editor (hover with 140ms debounce or click).
 * - Compact non-mobile (< 768px): popover with in-place drill-down + Back.
 * - Mobile phones: Mandate's content-fitted BottomSheet with in-place drill-down.
 */
export function MemoryFilterMenu(props: MemoryFilterControlsProps) {
  const isMobile = useIsMobile();
  const isCompactPopover = useMediaQuery("(max-width: 767px)");
  const [open, setOpen] = useState(false);
  const [activeKey, setActiveKey] = useState<MemoryFilterField | null>(null);
  const [fitsSideFlyout, setFitsSideFlyout] = useState(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hoverTimerRef = useRef<number | null>(null);

  const measureFlyoutRoom = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) {
      setFitsSideFlyout(true);
      return;
    }
    setFitsSideFlyout(window.innerWidth - rect.left >= SIDE_FLYOUT_MIN_SPACE_PX);
  };

  useEffect(() => {
    if (!open || isMobile) return;
    measureFlyoutRoom();
    window.addEventListener("resize", measureFlyoutRoom);
    return () => window.removeEventListener("resize", measureFlyoutRoom);
  }, [open, isMobile]);

  const inlineDrilldown = isCompactPopover || !fitsSideFlyout;

  const activeCount = useMemo(
    () => buildActiveMemoryPills(props).length,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- active count depends only on filters & project resolution
    [props.filters, props.resolveProject]
  );

  const cancelHover = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  useEffect(() => cancelHover, []);

  const handleOpenChange = (next: boolean) => {
    cancelHover();
    if (next && !isMobile) measureFlyoutRoom();
    setOpen(next);
    if (!next) setActiveKey(null);
  };

  const openField = (key: MemoryFilterField) => {
    cancelHover();
    setActiveKey(key);
  };

  const hoverField = (key: MemoryFilterField) => {
    if (isMobile || inlineDrilldown) return;
    cancelHover();
    if (activeKey === key) return;
    hoverTimerRef.current = window.setTimeout(() => {
      setActiveKey(key);
    }, HOVER_DELAY_MS);
  };

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (isImeEscape(event)) {
      event.preventDefault();
      return;
    }
    if (activeKey !== null && (isMobile || inlineDrilldown)) {
      event.preventDefault();
      setActiveKey(null);
    }
  };

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      data-slot="memory-filter-trigger"
      aria-label="Filter"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={isMobile ? () => handleOpenChange(!open) : undefined}
      className={cn(
        "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors pointer-coarse:min-h-10 pointer-coarse:px-3",
        open || activeCount > 0
          ? "border-primary/40 bg-sel text-foreground"
          : "border-border-soft bg-panel text-foreground/85 hover:border-border hover:bg-sel hover:text-foreground"
      )}
    >
      <Plus className={cn("h-3.5 w-3.5", open || activeCount > 0 ? "text-primary" : "text-muted-foreground")} aria-hidden />
      <span>Filter</span>
      {activeCount > 0 && (
        <span
          data-slot="memory-filter-count"
          className="num inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground"
        >
          {activeCount}
        </span>
      )}
    </button>
  );

  const activeMeta = activeKey ? FILTER_FIELDS.find((f) => f.key === activeKey) ?? null : null;

  const fieldList = (
    <div className={cn("flex flex-col gap-0.5", isMobile ? "min-h-0 flex-1 overflow-y-auto p-2" : "p-0.5")}>
      {!isMobile && (
        <div className="label-micro px-2.5 pt-1 pb-1 text-faint">Filter by</div>
      )}
      {FILTER_FIELDS.map((field) => {
        const preview = fieldPreviewValue(field.key, props.filters, props.resolveProject);
        const isSet = preview !== "";
        const isOpen = activeKey === field.key;
        return (
          <button
            key={field.key}
            type="button"
            data-filter-field={field.key}
            onClick={() => openField(field.key)}
            onMouseEnter={() => hoverField(field.key)}
            onMouseLeave={cancelHover}
            className={cn(
              "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors pointer-coarse:min-h-11 pointer-coarse:px-3 pointer-coarse:text-sm",
              isOpen ? "bg-sel text-foreground" : "text-foreground hover:bg-sel"
            )}
          >
            <span className={cn("shrink-0 font-medium", isSet && "text-primary")}>
              {field.label}
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-right text-2xs text-faint",
                field.key === "scope" && props.filters.projectId && "font-mono"
              )}
              title={preview || undefined}
            >
              {preview}
            </span>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
          </button>
        );
      })}
    </div>
  );

  if (isMobile) {
    return (
      <>
        {triggerButton}
        <BottomSheet
          open={open}
          onOpenChange={handleOpenChange}
          onEscapeKeyDown={handleEscapeKeyDown}
          slot="memory-filter-sheet"
          fitContent
          returnFocus={() => triggerRef.current}
          bodyClassName="flex flex-col overflow-hidden p-0"
          header={
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-soft pl-3 pr-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {activeMeta && (
                  <button
                    type="button"
                    aria-label="Back to filters"
                    onClick={() => setActiveKey(null)}
                    className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sel hover:text-foreground"
                  >
                    <ArrowLeft className="h-4 w-4" aria-hidden />
                  </button>
                )}
                <BottomSheetTitle className="truncate text-xs font-medium text-foreground">
                  {activeMeta ? activeMeta.label : "Filter"}
                </BottomSheetTitle>
              </div>
              <BottomSheetClose
                aria-label="Close"
                className="flex size-11 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <X className="size-5" aria-hidden />
              </BottomSheetClose>
            </div>
          }
        >
          {activeKey ? (
            <MemoryFilterEditor
              key={activeKey}
              fieldKey={activeKey}
              filterProps={props}
              isMobile
              showHeader={false}
              onDone={() => handleOpenChange(false)}
            />
          ) : (
            fieldList
          )}
        </BottomSheet>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={8}
        data-slot="memory-filter-menu"
        onEscapeKeyDown={handleEscapeKeyDown}
        className={cn(
          "group/menu relative overflow-visible p-1.5",
          inlineDrilldown ? "flex max-h-[var(--radix-popover-content-available-height)] w-72 flex-col overflow-hidden" : "w-56"
        )}
      >
        {inlineDrilldown && activeKey ? (
          <MemoryFilterEditor
            key={activeKey}
            fieldKey={activeKey}
            filterProps={props}
            isMobile={false}
            showHeader
            onBack={() => setActiveKey(null)}
            onDone={() => handleOpenChange(false)}
          />
        ) : (
          fieldList
        )}

        {!inlineDrilldown && activeKey && (
          <div
            data-slot="memory-filter-flyout"
            onMouseEnter={cancelHover}
            className="absolute top-0 left-[calc(100%+8px)] z-50 flex max-h-[min(22rem,var(--radix-popover-content-available-height))] w-[18rem] max-w-[calc(100vw-17rem)] flex-col overflow-hidden rounded-md border border-border-popover bg-popover p-2.5 text-popover-foreground shadow-popover before:absolute before:inset-y-0 before:-left-2.5 before:w-2.5 before:content-[''] group-data-[side=top]/menu:top-auto group-data-[side=top]/menu:bottom-0"
          >
            <MemoryFilterEditor
              key={activeKey}
              fieldKey={activeKey}
              filterProps={props}
              isMobile={false}
              showHeader
              onDone={() => handleOpenChange(false)}
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Active filter pill bar: hidden completely when no facet filters are active.
 * Clicking any pill opens its editor in place (popover on desktop, BottomSheet on mobile).
 */
export function MemoryFilterBar(props: MemoryFilterControlsProps) {
  const isMobile = useIsMobile();
  const [openPillKey, setOpenPillKey] = useState<MemoryFilterField | null>(null);
  const pillRefs = useRef<Partial<Record<MemoryFilterField, HTMLButtonElement | null>>>({});

  const { filters, resolveProject, onChange } = props;
  const pills = useMemo(
    () => buildActiveMemoryPills({ ...props, filters, resolveProject, onChange }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pill state depends on filters, project names, and setter
    [filters, resolveProject, onChange]
  );

  const openPillStillPresent = openPillKey !== null && pills.some((pill) => pill.key === openPillKey);
  if (openPillKey !== null && !openPillStillPresent) {
    setOpenPillKey(null);
  }
  const effectiveOpenKey = openPillStillPresent ? openPillKey : null;

  if (pills.length === 0) return null;

  const activeMobileMeta =
    isMobile && effectiveOpenKey
      ? FILTER_FIELDS.find((f) => f.key === effectiveOpenKey) ?? null
      : null;

  return (
    <div
      data-slot="memory-filter-bar"
      className="flex flex-wrap items-center gap-2 pointer-coarse:gap-2.5"
    >
      {pills.map((pill) => {
        const isOpen = effectiveOpenKey === pill.key;

        const mainBtn = (
          <button
            ref={(el) => {
              pillRefs.current[pill.key] = el;
            }}
            type="button"
            data-filter-pill={pill.key}
            aria-label={`${pill.label} is ${pill.value}, edit filter`}
            aria-expanded={isOpen}
            onClick={isMobile ? () => setOpenPillKey(isOpen ? null : pill.key) : undefined}
            className="inline-flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-l-[7px] px-2 text-xs text-foreground transition-colors hover:bg-sel pointer-coarse:min-h-9 pointer-coarse:px-2.5"
          >
            <span className="shrink-0 font-medium text-primary">{pill.label}</span>
            <span className="shrink-0 text-2xs text-faint">is</span>
            <span
              className={cn(
                "min-w-0 truncate font-medium text-foreground",
                pill.mono && "font-mono text-2xs"
              )}
              title={pill.value}
            >
              {pill.value}
            </span>
            <ChevronDown className="h-3 w-3 shrink-0 text-faint" aria-hidden />
          </button>
        );

        const removeBtn = (
          <button
            type="button"
            aria-label={pill.removeLabel}
            title={pill.removeLabel}
            onClick={() => {
              if (effectiveOpenKey === pill.key) setOpenPillKey(null);
              pill.remove();
            }}
            className="inline-flex min-h-7 w-7 shrink-0 items-center justify-center rounded-r-[7px] border-l border-primary/25 text-primary transition-colors hover:bg-primary/15 pointer-coarse:min-h-9 pointer-coarse:w-9"
          >
            <X className="h-3 w-3" aria-hidden />
          </button>
        );

        const pillChromeClass = cn(
          "inline-flex max-w-[min(22rem,100%)] items-stretch overflow-hidden rounded-lg border border-primary/30 bg-primary/8 transition-shadow",
          isOpen && "ring-2 ring-primary/20"
        );

        if (isMobile) {
          return (
            <div key={pill.key} className={pillChromeClass}>
              {mainBtn}
              {removeBtn}
            </div>
          );
        }

        return (
          <Popover
            key={pill.key}
            open={isOpen}
            onOpenChange={(next) => setOpenPillKey(next ? pill.key : null)}
          >
            <div className={pillChromeClass}>
              <PopoverTrigger asChild>{mainBtn}</PopoverTrigger>
              {removeBtn}
            </div>
            <PopoverContent
              align="start"
              collisionPadding={8}
              data-slot="memory-filter-pill-editor"
              onEscapeKeyDown={(event) => {
                if (isImeEscape(event)) event.preventDefault();
              }}
              className="flex max-h-[min(22rem,var(--radix-popover-content-available-height))] w-[18rem] flex-col overflow-hidden p-2.5"
            >
              <MemoryFilterEditor
                fieldKey={pill.key}
                filterProps={props}
                isMobile={false}
                showHeader
                onDone={() => setOpenPillKey(null)}
              />
            </PopoverContent>
          </Popover>
        );
      })}

      <button
        type="button"
        onClick={() => {
          setOpenPillKey(null);
          props.onClearAll();
        }}
        className="inline-flex min-h-7 shrink-0 items-center rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-9 pointer-coarse:px-2.5"
      >
        Clear all
      </button>

      {isMobile && activeMobileMeta && effectiveOpenKey && (
        <BottomSheet
          open
          onOpenChange={(next) => {
            if (!next) setOpenPillKey(null);
          }}
          onEscapeKeyDown={(event) => {
            if (isImeEscape(event)) event.preventDefault();
          }}
          slot="memory-filter-sheet"
          fitContent
          returnFocus={() => pillRefs.current[effectiveOpenKey] ?? null}
          bodyClassName="flex flex-col overflow-hidden p-0"
          header={
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-soft pl-4 pr-1.5">
              <BottomSheetTitle className="truncate text-xs font-medium text-foreground">
                {activeMobileMeta.label}
              </BottomSheetTitle>
              <BottomSheetClose
                aria-label="Close"
                className="flex size-11 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <X className="size-5" aria-hidden />
              </BottomSheetClose>
            </div>
          }
        >
          <MemoryFilterEditor
            fieldKey={effectiveOpenKey}
            filterProps={props}
            isMobile
            showHeader={false}
            onDone={() => setOpenPillKey(null)}
          />
        </BottomSheet>
      )}
    </div>
  );
}

function MemoryFilterEditor({
  fieldKey,
  filterProps,
  isMobile,
  showHeader,
  onBack,
  onDone
}: {
  fieldKey: MemoryFilterField;
  filterProps: MemoryFilterControlsProps;
  isMobile: boolean;
  showHeader: boolean;
  onBack?: () => void;
  onDone: () => void;
}) {
  const meta = FILTER_FIELDS.find((f) => f.key === fieldKey)!;
  const { filters, stats, onChange } = filterProps;

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col gap-2", isMobile && "p-3")}>
      {showHeader && (
        <div className="flex items-center gap-1.5">
          {onBack && (
            <button
              type="button"
              aria-label="Back to filters"
              onClick={onBack}
              className="-ml-1 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-sel hover:text-foreground"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
          <span className="text-xs font-semibold text-foreground">{meta.label}</span>
        </div>
      )}

      {fieldKey === "scope" ? (
        <ScopeEditor
          value={filters.projectId ? `project:${filters.projectId}` : filters.scope}
          options={scopeOptions(stats, filters.projectId)}
          isMobile={isMobile}
          onSelect={(value) => {
            onChange(
              value.startsWith("project:")
                ? { ...filters, scope: "all", projectId: value.slice("project:".length) }
                : { ...filters, scope: value as MemoryFilters["scope"], projectId: "" }
            );
            onDone();
          }}
        />
      ) : fieldKey === "type" ? (
        <OptionListEditor
          ariaLabel="Type"
          value={filters.type}
          options={TYPE_FILTERS.map((v) => ({ value: v, label: TYPE_OPTION_LABEL[v] }))}
          onSelect={(value) => {
            onChange({ ...filters, type: value as TypeFilter });
            onDone();
          }}
        />
      ) : (
        <OptionListEditor
          ariaLabel="Source"
          value={filters.source}
          options={SOURCE_FILTERS.map((v) => ({ value: v, label: SOURCE_OPTION_LABEL[v] }))}
          onSelect={(value) => {
            onChange({ ...filters, source: value as SourceFilter });
            onDone();
          }}
        />
      )}

      <p className="shrink-0 text-2xs leading-snug text-faint">{meta.hint}</p>
    </div>
  );
}

function OptionListEditor({
  ariaLabel,
  value,
  options,
  onSelect
}: {
  ariaLabel: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onSelect: (value: string) => void;
}) {
  return (
    <div role="group" aria-label={ariaLabel} className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
      {options.map((option) => {
        const chosen = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={chosen}
            data-chosen={chosen ? "" : undefined}
            onClick={() => onSelect(option.value)}
            className={cn(
              "relative flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors pointer-coarse:min-h-11 pointer-coarse:text-sm",
              chosen
                ? "bg-primary/8 font-medium text-primary"
                : "text-foreground hover:bg-sel"
            )}
          >
            <span className="min-w-0 truncate">{option.label}</span>
            {chosen && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />}
          </button>
        );
      })}
    </div>
  );
}

function ScopeEditor({
  value,
  options,
  isMobile,
  onSelect
}: {
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  isMobile: boolean;
  onSelect: (value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const typed = query.trim().toLowerCase();

  const { general, projects } = useMemo(() => {
    const filtered = typed
      ? options.filter((o) => o.label.toLowerCase().includes(typed))
      : options;
    return {
      general: filtered.filter((o) => !o.value.startsWith("project:")),
      projects: filtered.filter((o) => o.value.startsWith("project:"))
    };
  }, [options, typed]);

  const allShown = useMemo(() => [...general, ...projects], [general, projects]);
  const defaultHighlight =
    allShown.some((o) => o.value === value) ? value : (allShown[0]?.value ?? "");
  const [highlight, setHighlight] = useState(defaultHighlight);
  const effectiveHighlight = allShown.some((o) => o.value === highlight) ? highlight : defaultHighlight;

  const handleSearch = (next: string) => {
    setQuery(next);
    const lower = next.trim().toLowerCase();
    const first = lower
      ? options.find((o) => o.label.toLowerCase().includes(lower))
      : options[0];
    if (first) setHighlight(first.value);
  };

  return (
    <Command
      shouldFilter={false}
      loop
      label="Scope"
      value={effectiveHighlight}
      onValueChange={setHighlight}
      className="flex min-h-0 flex-1 flex-col gap-1.5"
    >
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-faint" aria-hidden />
        <Command.Input
          value={query}
          onValueChange={handleSearch}
          placeholder="Search scope or project…"
          autoFocus={!isMobile}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={cn(
            "w-full rounded-md border border-border-soft bg-background pl-8 pr-8 text-xs text-foreground outline-none placeholder:text-chrome focus:border-ring focus:ring-2 focus:ring-ring/25 pointer-coarse:pr-10",
            isMobile ? "h-10 text-sm" : "h-8"
          )}
        />
        {query !== "" && (
          <button
            type="button"
            aria-label="Clear scope search"
            onClick={() => handleSearch("")}
            className="hit absolute right-1.5 inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-sel hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden />
          </button>
        )}
      </div>

      <Command.List
        className={cn(
          "min-h-0 flex-1 overflow-y-auto",
          isMobile && "max-h-[45dvh]"
        )}
      >
        <Command.Empty className="px-2 py-3 text-center text-xs text-faint">
          No match
        </Command.Empty>

        {general.map((option) => {
          const chosen = option.value === value;
          return (
            <Command.Item
              key={option.value}
              value={option.value}
              onSelect={() => onSelect(option.value)}
              data-chosen={chosen ? "" : undefined}
              className={cn(
                "relative flex cursor-default select-none items-center gap-2 rounded-md py-1.5 pr-7 pl-2 text-xs outline-none pointer-coarse:min-h-11 pointer-coarse:text-sm data-[selected=true]:bg-sel",
                chosen && "bg-primary/8 font-medium text-primary"
              )}
            >
              <span className="min-w-0 truncate">{option.label}</span>
              {chosen && <Check className="absolute right-2 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />}
            </Command.Item>
          );
        })}

        {general.length > 0 && projects.length > 0 && (
          <div className="my-1 h-px bg-border-soft" />
        )}

        {projects.map((option) => {
          const chosen = option.value === value;
          return (
            <Command.Item
              key={option.value}
              value={option.value}
              onSelect={() => onSelect(option.value)}
              data-chosen={chosen ? "" : undefined}
              className={cn(
                "relative flex cursor-default select-none items-center gap-2 rounded-md py-1.5 pr-7 pl-2 font-mono text-2xs outline-none pointer-coarse:min-h-11 pointer-coarse:text-xs data-[selected=true]:bg-sel",
                chosen && "bg-primary/8 font-medium text-primary"
              )}
            >
              <span className="min-w-0 truncate">{option.label}</span>
              {chosen && <Check className="absolute right-2 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />}
            </Command.Item>
          );
        })}
      </Command.List>
    </Command>
  );
}

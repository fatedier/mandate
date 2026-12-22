import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Command } from "cmdk";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  Search,
  X
} from "lucide-react";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { SearchSelectOption } from "@/components/ui/search-select";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { formatCalendarDay } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { LlmCallView } from "@shared/api-contracts";
import { roleLabel } from "../ledger-copy";
import type { StatusFilter } from "../types";
import { parseProviderModelValue, providerModelValue } from "./model-options";

export type EditableFilterKey = "model" | "purpose" | "status" | "q";
export type LinkFilterKey = "scopeType" | "day" | "fallback" | "agent";

interface FilterFieldMeta {
  key: EditableFilterKey;
  label: string;
  operator: "is" | "matches";
  hint: string;
}

const FILTER_FIELDS: readonly FilterFieldMeta[] = [
  {
    key: "model",
    label: "Model",
    operator: "is",
    hint: "Filter by provider & model seen in logs."
  },
  {
    key: "purpose",
    label: "Purpose",
    operator: "is",
    hint: "Filter by the runtime step that triggered this call."
  },
  {
    key: "status",
    label: "Status",
    operator: "is",
    hint: "Changes apply immediately so you can judge the list behind."
  },
  {
    key: "q",
    label: "Call ID",
    operator: "matches",
    hint: "Prefix or substring match · press Enter or Apply."
  }
];

const STATUS_OPTIONS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "Any" },
  { value: "succeeded", label: "Succeeded" },
  { value: "failed", label: "Failed" },
  { value: "running", label: "Running" }
];

const ANY_ITEM = "__mandate_log_filter_any__";
const HOVER_DELAY_MS = 140;

export interface LogFilterStateProps {
  statusFilter: StatusFilter;
  viewFilter: LlmCallView | null;
  purposeFilter: string | null;
  providerFilter: string | null;
  modelFilter: string | null;
  queryFilter: string | null;
  scopeTypeFilter: string | null;
  dayFilter: string | null;
  fallbackFilter: string | null;
  agentFilter: string | null;
  purposeOptions: SearchSelectOption[];
  modelOptions: SearchSelectOption[];
  onStatusFilterChange: (next: StatusFilter) => void;
  onPurposeFilterChange: (next: string | null) => void;
  onProviderModelFilterChange: (provider: string | null, model: string | null) => void;
  onQueryFilterApply: (q: string | null) => void;
  onRemoveLinkFilter: (name: LinkFilterKey) => void;
  onClearAll: () => void;
}

export interface ActiveLogFilterPill {
  key: EditableFilterKey | LinkFilterKey;
  label: string;
  operator: "is" | "matches";
  value: string;
  mono: boolean;
  editable: boolean;
  removeLabel: string;
  remove: () => void;
}

function formatModelDisplay(
  providerFilter: string | null,
  modelFilter: string | null,
  modelOptions: SearchSelectOption[]
): string {
  if (providerFilter === null && !modelFilter) return "";
  const encoded = providerModelValue(providerFilter, modelFilter);
  const found = modelOptions.find((option) => option.value === encoded && option.value !== "");
  if (found) return found.label;
  if (providerFilter === "") return modelFilter ? `(no connection) / ${modelFilter}` : "(no connection)";
  return `${providerFilter ?? "*"}${modelFilter ? ` / ${modelFilter}` : ""}`;
}

function fieldPreviewValue(key: EditableFilterKey, props: LogFilterStateProps): string {
  switch (key) {
    case "model":
      return formatModelDisplay(props.providerFilter, props.modelFilter, props.modelOptions);
    case "purpose":
      return props.purposeFilter ?? "";
    case "status":
      return props.statusFilter === "all" ? "" : props.statusFilter;
    case "q":
      return props.queryFilter ?? "";
  }
}

/** Build the unified list of active filter pills shown in LogFilterBar.
 *  When `status=failed` is the sole status set under no other view preset, the
 *  top `Failed` preset already communicates it, so it isn't duplicated here. */
function buildActiveFilterPills(props: LogFilterStateProps): ActiveLogFilterPill[] {
  const pills: ActiveLogFilterPill[] = [];
  const modelValue = formatModelDisplay(props.providerFilter, props.modelFilter, props.modelOptions);
  if (modelValue) {
    pills.push({
      key: "model",
      label: "Model",
      operator: "is",
      value: modelValue,
      mono: true,
      editable: true,
      removeLabel: "Remove Model filter",
      remove: () => props.onProviderModelFilterChange(null, null)
    });
  }
  if (props.purposeFilter) {
    pills.push({
      key: "purpose",
      label: "Purpose",
      operator: "is",
      value: props.purposeFilter,
      mono: true,
      editable: true,
      removeLabel: "Remove Purpose filter",
      remove: () => props.onPurposeFilterChange(null)
    });
  }
  const showStatusPill =
    props.statusFilter !== "all" && !(props.statusFilter === "failed" && props.viewFilter === null);
  if (showStatusPill) {
    pills.push({
      key: "status",
      label: "Status",
      operator: "is",
      value: props.statusFilter,
      mono: false,
      editable: true,
      removeLabel: "Remove Status filter",
      remove: () => props.onStatusFilterChange("all")
    });
  }
  if (props.queryFilter) {
    pills.push({
      key: "q",
      label: "Call ID",
      operator: "matches",
      value: props.queryFilter,
      mono: true,
      editable: true,
      removeLabel: "Clear call ID",
      remove: () => props.onQueryFilterApply(null)
    });
  }
  if (props.agentFilter) {
    pills.push({
      key: "agent",
      label: "Agent",
      operator: "is",
      value: roleLabel(props.agentFilter),
      mono: false,
      editable: false,
      removeLabel: "Remove Agent filter",
      remove: () => props.onRemoveLinkFilter("agent")
    });
  }
  if (props.dayFilter) {
    pills.push({
      key: "day",
      label: "Day",
      operator: "is",
      value: formatCalendarDay(props.dayFilter) || props.dayFilter,
      mono: false,
      editable: false,
      removeLabel: "Remove Day filter",
      remove: () => props.onRemoveLinkFilter("day")
    });
  }
  if (props.scopeTypeFilter) {
    pills.push({
      key: "scopeType",
      label: "Scope",
      operator: "is",
      value: props.scopeTypeFilter,
      mono: true,
      editable: false,
      removeLabel: "Remove Scope filter",
      remove: () => props.onRemoveLinkFilter("scopeType")
    });
  }
  if (props.fallbackFilter) {
    pills.push({
      key: "fallback",
      label: "Attempt",
      operator: "is",
      value: props.fallbackFilter === "1" ? "fallback" : "primary",
      mono: false,
      editable: false,
      removeLabel: "Remove Attempt filter",
      remove: () => props.onRemoveLinkFilter("fallback")
    });
  }
  return pills;
}

/**
 * Nova-inspired `+ Filter` cascading menu trigger:
 * - Desktop (>= 768px): popover field list + independent left-side flyout editor
 *   (hover with 140ms debounce or click to open).
 * - Compact non-mobile (< 768px): popover with in-place drill-down + Back button.
 * - Mobile phones: Mandate's content-fitted BottomSheet with in-place drill-down,
 *   keeping the searchable list cleanly inside short keyboard viewports (400px).
 */
export function LogFilterMenu(props: LogFilterStateProps) {
  const isMobile = useIsMobile();
  const isCompactPopover = useMediaQuery("(max-width: 767px)");
  const [open, setOpen] = useState(false);
  const [activeKey, setActiveKey] = useState<EditableFilterKey | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hoverTimerRef = useRef<number | null>(null);

  const cancelHover = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  useEffect(() => cancelHover, []);

  const handleOpenChange = (next: boolean) => {
    cancelHover();
    setOpen(next);
    if (!next) setActiveKey(null);
  };

  const openField = (key: EditableFilterKey) => {
    cancelHover();
    setActiveKey(key);
  };

  const hoverField = (key: EditableFilterKey) => {
    if (isMobile || isCompactPopover) return;
    cancelHover();
    if (activeKey === key) return;
    hoverTimerRef.current = window.setTimeout(() => {
      setActiveKey(key);
    }, HOVER_DELAY_MS);
  };

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) {
      event.preventDefault();
      return;
    }
    if (activeKey !== null && (isMobile || isCompactPopover)) {
      event.preventDefault();
      setActiveKey(null);
    }
  };

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      data-slot="log-filter-trigger"
      aria-label="Filter"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={isMobile ? () => handleOpenChange(!open) : undefined}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors pointer-coarse:min-h-10 pointer-coarse:px-3",
        open
          ? "border-primary/40 bg-sel text-foreground"
          : "border-border-soft bg-background text-foreground/85 hover:border-border hover:bg-sel hover:text-foreground"
      )}
    >
      <Plus className={cn("h-3.5 w-3.5", open ? "text-primary" : "text-muted-foreground")} aria-hidden />
      <span>Filter</span>
    </button>
  );

  const activeMeta = activeKey ? FILTER_FIELDS.find((f) => f.key === activeKey) ?? null : null;

  const fieldList = (
    <div className={cn("flex flex-col gap-0.5", isMobile ? "p-2" : "p-0.5")}>
      {!isMobile && (
        <div className="label-micro px-2.5 pt-1 pb-1 text-faint">Filter by</div>
      )}
      {FILTER_FIELDS.map((field) => {
        const preview = fieldPreviewValue(field.key, props);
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
                field.key !== "status" && "font-mono"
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
          slot="log-filter-sheet"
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
            <LogFilterEditor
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
        align="end"
        collisionPadding={8}
        data-slot="log-filter-menu"
        onEscapeKeyDown={handleEscapeKeyDown}
        className={cn(
          "group/menu relative overflow-visible p-1.5",
          isCompactPopover ? "flex max-h-[var(--radix-popover-content-available-height)] w-72 flex-col overflow-hidden" : "w-60"
        )}
      >
        {isCompactPopover && activeKey ? (
          <LogFilterEditor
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

        {!isCompactPopover && activeKey && (
          <div
            data-slot="log-filter-flyout"
            onMouseEnter={cancelHover}
            className="absolute top-0 right-[calc(100%+8px)] z-50 flex max-h-[min(22rem,var(--radix-popover-content-available-height))] w-[19rem] max-w-[calc(100vw-18rem)] flex-col overflow-hidden rounded-md border border-border-popover bg-popover p-2.5 text-popover-foreground shadow-popover before:absolute before:inset-y-0 before:-right-2.5 before:w-2.5 before:content-[''] group-data-[side=top]/menu:top-auto group-data-[side=top]/menu:bottom-0"
          >
            <LogFilterEditor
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
 * Active filter pill bar: hidden completely when no filters are active.
 * Each editable pill (`Field is Value ▾ | ×`) opens its field editor anchored
 * directly underneath the pill (or in a BottomSheet on mobile) for in-place edits.
 */
export function LogFilterBar(props: LogFilterStateProps) {
  const isMobile = useIsMobile();
  const [openPillKey, setOpenPillKey] = useState<EditableFilterKey | null>(null);
  const pillRefs = useRef<Partial<Record<EditableFilterKey, HTMLButtonElement | null>>>({});

  const pills = useMemo(() => buildActiveFilterPills(props), [props]);

  // Clear stored `openPillKey` whenever its pill disappears (e.g. Status
  // changing from Succeeded to Failed hands off to the Failed preset) so
  // re-adding that filter later never reopens a stale pill editor.
  const openPillStillPresent =
    openPillKey !== null && pills.some((pill) => pill.key === openPillKey && pill.editable);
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
      data-slot="log-filter-bar"
      className="flex flex-wrap items-center gap-2 border-t border-border-soft bg-muted/20 px-3 py-2 pointer-coarse:gap-2.5 pointer-coarse:py-2.5"
    >
      {pills.map((pill) => {
        const isEditable = pill.editable;
        const editableKey = isEditable ? (pill.key as EditableFilterKey) : null;
        const isOpen = editableKey !== null && effectiveOpenKey === editableKey;

        const mainBtn = (
          <button
            ref={
              editableKey
                ? (el) => {
                    pillRefs.current[editableKey] = el;
                  }
                : undefined
            }
            type="button"
            disabled={!isEditable}
            data-filter-pill={pill.key}
            aria-label={isEditable ? `${pill.label} ${pill.operator} ${pill.value}, edit filter` : undefined}
            aria-expanded={isEditable ? isOpen : undefined}
            onClick={
              isEditable && isMobile && editableKey
                ? () => setOpenPillKey(isOpen ? null : editableKey)
                : undefined
            }
            className={cn(
              "inline-flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-l-[7px] px-2 text-xs text-foreground transition-colors pointer-coarse:min-h-9 pointer-coarse:px-2.5",
              isEditable
                ? "cursor-pointer hover:bg-sel"
                : "cursor-default"
            )}
          >
            <span
              className={cn(
                "shrink-0 font-medium",
                isEditable ? "text-primary" : "text-phase-working"
              )}
            >
              {pill.label}
            </span>
            <span className="shrink-0 text-2xs text-faint">{pill.operator}</span>
            <span
              className={cn(
                "min-w-0 truncate font-medium text-foreground",
                pill.mono && "font-mono text-2xs"
              )}
              title={pill.value}
            >
              {pill.value}
            </span>
            {isEditable && <ChevronDown className="h-3 w-3 shrink-0 text-faint" aria-hidden />}
          </button>
        );

        const removeBtn = (
          <button
            type="button"
            aria-label={pill.removeLabel}
            title={pill.removeLabel}
            onClick={() => {
              if (editableKey && effectiveOpenKey === editableKey) setOpenPillKey(null);
              pill.remove();
            }}
            className={cn(
              "inline-flex min-h-7 w-7 shrink-0 items-center justify-center rounded-r-[7px] border-l transition-colors pointer-coarse:min-h-9 pointer-coarse:w-9",
              isEditable
                ? "border-primary/25 text-primary hover:bg-primary/15"
                : "border-phase-working/25 text-phase-working hover:bg-phase-working/15"
            )}
          >
            <X className="h-3 w-3" aria-hidden />
          </button>
        );

        const pillChromeClass = cn(
          "inline-flex max-w-[min(22rem,100%)] items-stretch overflow-hidden rounded-lg border transition-shadow",
          isEditable
            ? "border-primary/30 bg-primary/8"
            : "border-phase-working/30 bg-phase-working/8",
          isOpen && "ring-2 ring-primary/20"
        );

        if (!isEditable || isMobile || !editableKey) {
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
            onOpenChange={(next) => setOpenPillKey(next ? editableKey : null)}
          >
            <div className={pillChromeClass}>
              <PopoverTrigger asChild>{mainBtn}</PopoverTrigger>
              {removeBtn}
            </div>
            <PopoverContent
              align="start"
              collisionPadding={8}
              data-slot="log-filter-pill-editor"
              onEscapeKeyDown={(event) => {
                if (event.isComposing || event.keyCode === 229) event.preventDefault();
              }}
              className="flex max-h-[min(22rem,var(--radix-popover-content-available-height))] w-[19rem] flex-col overflow-hidden p-2.5"
            >
              <LogFilterEditor
                fieldKey={editableKey}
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
        className="ml-auto inline-flex min-h-7 shrink-0 items-center rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-9 pointer-coarse:px-2.5"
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
            if (event.isComposing || event.keyCode === 229) event.preventDefault();
          }}
          slot="log-filter-sheet"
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
          <LogFilterEditor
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

function LogFilterEditor({
  fieldKey,
  filterProps,
  isMobile,
  showHeader,
  onBack,
  onDone
}: {
  fieldKey: EditableFilterKey;
  filterProps: LogFilterStateProps;
  isMobile: boolean;
  showHeader: boolean;
  onBack?: () => void;
  onDone: () => void;
}) {
  const meta = FILTER_FIELDS.find((f) => f.key === fieldKey)!;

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

      {fieldKey === "status" ? (
        <StatusEditor
          value={filterProps.statusFilter}
          onChange={(next) => {
            filterProps.onStatusFilterChange(next);
            if (next === "all" || (next === "failed" && filterProps.viewFilter === null)) {
              onDone();
            }
          }}
        />
      ) : fieldKey === "model" ? (
        <CandidateListEditor
          key="model"
          ariaLabel="Model"
          anyLabel="Any Model"
          searchPlaceholder="Search models…"
          value={providerModelValue(filterProps.providerFilter, filterProps.modelFilter)}
          options={filterProps.modelOptions}
          isMobile={isMobile}
          onSelect={(value) => {
            const decoded = parseProviderModelValue(value);
            filterProps.onProviderModelFilterChange(decoded.provider, decoded.model);
            onDone();
          }}
        />
      ) : fieldKey === "purpose" ? (
        <CandidateListEditor
          key="purpose"
          ariaLabel="Purpose"
          anyLabel="Any Purpose"
          searchPlaceholder="Search purposes…"
          value={filterProps.purposeFilter ?? ""}
          options={filterProps.purposeOptions}
          isMobile={isMobile}
          onSelect={(value) => {
            filterProps.onPurposeFilterChange(value || null);
            onDone();
          }}
        />
      ) : (
        <CallIdEditor
          key={filterProps.queryFilter ?? ""}
          initialValue={filterProps.queryFilter ?? ""}
          isMobile={isMobile}
          onApply={(next) => {
            filterProps.onQueryFilterApply(next);
            onDone();
          }}
        />
      )}

      <p className="text-2xs leading-snug text-faint">{meta.hint}</p>
    </div>
  );
}

function StatusEditor({
  value,
  onChange
}: {
  value: StatusFilter;
  onChange: (next: StatusFilter) => void;
}) {
  return (
    <div role="group" aria-label="Status" className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
      {STATUS_OPTIONS.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              "inline-flex h-8 items-center justify-center rounded-md border px-2 text-xs font-medium transition-colors pointer-coarse:min-h-10",
              active
                ? "border-primary/40 bg-sel text-primary"
                : "border-border-soft bg-background text-muted-foreground hover:bg-sel hover:text-foreground"
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function CandidateListEditor({
  ariaLabel,
  anyLabel,
  searchPlaceholder,
  value,
  options,
  isMobile,
  onSelect
}: {
  ariaLabel: string;
  anyLabel: string;
  searchPlaceholder: string;
  value: string;
  options: SearchSelectOption[];
  isMobile: boolean;
  onSelect: (value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const candidates = useMemo(
    () => options.filter((option) => option.value !== ""),
    [options]
  );
  const typed = query.trim().toLowerCase();
  const shown = useMemo(
    () =>
      typed
        ? candidates.filter((option) => option.label.toLowerCase().includes(typed))
        : candidates,
    [candidates, typed]
  );
  const isSet = value !== "";
  const defaultHighlight =
    shown.some((option) => option.value === value)
      ? value
      : (shown[0]?.value ?? (isSet ? ANY_ITEM : ""));
  const [highlight, setHighlight] = useState(defaultHighlight);
  const effectiveHighlight =
    shown.some((option) => option.value === highlight) || (highlight === ANY_ITEM && isSet && !typed)
      ? highlight
      : defaultHighlight;

  const handleSearch = (next: string) => {
    setQuery(next);
    const lower = next.trim().toLowerCase();
    const first = lower
      ? candidates.find((option) => option.label.toLowerCase().includes(lower))
      : candidates[0];
    if (first) setHighlight(first.value);
  };

  return (
    <Command
      shouldFilter={false}
      loop
      label={ariaLabel}
      value={effectiveHighlight}
      onValueChange={setHighlight}
      className="flex min-h-0 flex-1 flex-col gap-1.5"
    >
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-faint" aria-hidden />
        <Command.Input
          value={query}
          onValueChange={handleSearch}
          placeholder={searchPlaceholder}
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
            aria-label={`Clear ${ariaLabel.toLowerCase()} search`}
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

        {isSet && !typed && (
          <>
            <Command.Item
              value={ANY_ITEM}
              onSelect={() => onSelect("")}
              className="relative flex cursor-default select-none items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground outline-none pointer-coarse:min-h-11 data-[selected=true]:bg-sel data-[selected=true]:text-foreground"
            >
              <span>{anyLabel}</span>
            </Command.Item>
            <div className="my-1 h-px bg-border-soft" />
          </>
        )}

        {shown.map((option) => {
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

function CallIdEditor({
  initialValue,
  isMobile,
  onApply
}: {
  initialValue: string;
  isMobile: boolean;
  onApply: (next: string | null) => void;
}) {
  const [draft, setDraft] = useState(initialValue);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    onApply(trimmed || null);
  };

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-2">
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-faint" aria-hidden />
        <input
          aria-label="Call ID"
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          placeholder="e.g. llm_01K9…"
          autoFocus={!isMobile}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="h-8 w-full rounded-md border border-border-soft bg-background pl-8 pr-8 font-mono text-xs text-foreground outline-none placeholder:font-sans placeholder:text-chrome focus:border-ring focus:ring-2 focus:ring-ring/25 pointer-coarse:h-10 pointer-coarse:pr-10"
        />
        {draft !== "" && (
          <button
            type="button"
            aria-label="Clear call ID input"
            onClick={() => setDraft("")}
            className="hit absolute right-1.5 inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-sel hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden />
          </button>
        )}
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={() => onApply(null)}
          className="inline-flex h-7 items-center rounded-md border border-border-soft px-2.5 text-xs text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-9"
        >
          Clear
        </button>
        <button
          type="submit"
          className="inline-flex h-7 items-center rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 pointer-coarse:min-h-9"
        >
          Apply
        </button>
      </div>
    </form>
  );
}

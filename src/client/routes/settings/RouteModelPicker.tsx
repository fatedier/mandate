import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Search, X } from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cn } from "@/lib/utils";
import { markLetter } from "./provider-display";
import { ProviderMark } from "./ProviderMark";
import { modelMenuGroups, type ModelMenuGroup } from "./routing-form";
import type { SettingsConfigResponse } from "@shared/settings";

export interface PickerSpecialOption {
  id: string;
  label: string;
  description?: string;
  active?: boolean;
  onSelect: () => void;
}

/**
 * Searchable compound model picker shared by tier triggers, nested role
 * triggers, Quick judgements triggers, step model pickers, and "+ Add fallback".
 * Optional `specialOptions` appear at the top (e.g. "Follow Default",
 * "Follow Fast tasks (Low)", "Off") before provider-grouped models.
 */
export function RouteModelPicker({
  open,
  onOpenChange,
  title,
  description,
  config,
  used = EMPTY_SET,
  current,
  decisions = false,
  decisionsOnly = false,
  embeddingsOnly = false,
  allowAcp = true,
  specialOptions = [],
  footerNote,
  emptyNotice,
  resolveFallbackFocus,
  onPickModel
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  config: SettingsConfigResponse;
  used?: ReadonlySet<string>;
  current?: string;
  decisions?: boolean;
  decisionsOnly?: boolean;
  embeddingsOnly?: boolean;
  allowAcp?: boolean;
  specialOptions?: PickerSpecialOption[];
  footerNote?: ReactNode;
  emptyNotice?: ReactNode;
  /** Fallback element to focus when the invoking trigger unmounted (e.g. a
   *  step row whose React key changed after replacing its model). */
  resolveFallbackFocus?: () => HTMLElement | null;
  onPickModel: (modelRef: string) => void;
}) {
  const isMobile = useIsMobile();
  const [query, setQuery] = useState("");
  const returnFocusRef = useRef<HTMLElement | null>(null);

  // Capture the invoking control before Radix's FocusScope moves focus inside
  // the dialog so keyboard users return to their exact trigger on close.
  useLayoutEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !active.closest('[data-slot="route-model-picker"]')) {
      returnFocusRef.current = active;
    }
  }, [open]);

  const handleOpenChange = (next: boolean) => {
    if (!next) setQuery("");
    onOpenChange(next);
  };

  const groups = useMemo(
    () => modelMenuGroups(config, used, current, { decisions, decisionsOnly, embeddingsOnly, allowAcp }),
    [config, used, current, decisions, decisionsOnly, embeddingsOnly, allowAcp]
  );

  const shared = useMemo(() => sharedShortNames(groups), [groups]);

  const normalizedQuery = query.trim().toLowerCase();

  const visibleSpecials = useMemo(() => {
    if (!normalizedQuery) return specialOptions;
    return specialOptions.filter((opt) =>
      `${opt.label} ${opt.description ?? ""}`.toLowerCase().includes(normalizedQuery)
    );
  }, [specialOptions, normalizedQuery]);

  const visibleGroups = useMemo(() => {
    if (!normalizedQuery) return groups;
    const filtered: ModelMenuGroup[] = [];
    for (const group of groups) {
      const groupMatches =
        group.providerName.toLowerCase().includes(normalizedQuery) ||
        group.provider.toLowerCase().includes(normalizedQuery);
      const models = groupMatches
        ? group.models
        : group.models.filter((m) =>
            `${m.modelId} ${m.ref} ${group.providerName}`.toLowerCase().includes(normalizedQuery)
          );
      if (models.length > 0) filtered.push({ ...group, models });
    }
    return filtered;
  }, [groups, normalizedQuery]);

  const hasAnyModels = groups.some((g) => g.models.length > 0);
  const hasVisibleResults = visibleSpecials.length > 0 || visibleGroups.length > 0;

  const resolveReturnFocus = () => {
    const captured = returnFocusRef.current;
    returnFocusRef.current = null;
    return captured?.isConnected ? captured : (resolveFallbackFocus?.() ?? null);
  };

  const pickerBody = (
    <>
      <div className="shrink-0 border-b border-border-soft px-3 py-2">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 size-3.5 text-faint" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models or providers…"
            aria-label="Search models or providers"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="h-8 w-full rounded-md border border-border-soft bg-background pl-8 pr-8 text-xs text-foreground outline-none placeholder:text-chrome focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9 pointer-coarse:text-sm [&::-webkit-search-cancel-button]:hidden"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear filter"
              onClick={() => setQuery("")}
              className="hit absolute right-1.5 flex size-6 items-center justify-center rounded text-chrome hover:bg-sel hover:text-foreground pointer-coarse:size-7"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      <div role="listbox" aria-label={title} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
        {visibleSpecials.length > 0 ? (
          <div className="mb-1.5 flex flex-col gap-1">
            {visibleSpecials.map((option) => (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={Boolean(option.active)}
                data-picker-option={option.id}
                onClick={() => {
                  option.onSelect();
                  handleOpenChange(false);
                }}
                className={cn(
                  "flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors outline-none hover:bg-sel focus-visible:ring-[3px] focus-visible:ring-ring/30 pointer-coarse:min-h-11",
                  option.active
                    ? "border-status-review/60 bg-status-review/10"
                    : "border-border-soft bg-background"
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-foreground">{option.label}</span>
                  {option.description ? (
                    <span className="block truncate text-2xs text-muted-foreground">{option.description}</span>
                  ) : null}
                </span>
                {option.active ? <Check className="size-3.5 shrink-0 text-status-review" aria-hidden /> : null}
              </button>
            ))}
          </div>
        ) : null}

        {visibleGroups.map((group) => (
          <div key={group.provider} className="mb-1">
            <div
              data-slot="model-menu-group"
              className="label-micro flex items-center justify-between gap-2 px-2 pb-1 pt-2 text-faint"
            >
              <span className="truncate">{group.providerName}</span>
              {group.providerType === "acp" ? (
                <span className="shrink-0 rounded border border-border-soft px-1.5 py-px font-sans text-[10px] font-normal normal-case tracking-normal text-faint">
                  ACP CLI
                </span>
              ) : null}
            </div>
            <div className="flex flex-col gap-0.5">
              {group.models.map((model) => {
                const selected = model.ref === current;
                return (
                  <button
                    key={model.ref}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-ref={model.ref}
                    disabled={model.used}
                    title={`${group.providerName}/${model.modelId}`}
                    onClick={() => {
                      onPickModel(model.ref);
                      handleOpenChange(false);
                    }}
                    className={cn(
                      "flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-sel focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45 pointer-coarse:min-h-11",
                      selected && "bg-status-review/10"
                    )}
                  >
                    <ProviderMark letter={markLetter(group.providerName)} size="sm" />
                    <span className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                      {model.modelId}
                    </span>
                    {shared.has(shortName(model.modelId)) ? (
                      <span
                        data-slot="model-provider-badge"
                        className="max-w-[40%] shrink-0 truncate rounded border border-border-soft bg-sel px-1.5 py-0.5 text-2xs text-muted-foreground"
                      >
                        {group.providerName}
                      </span>
                    ) : null}
                    {model.used ? (
                      <span className="shrink-0 text-2xs text-faint">in chain</span>
                    ) : null}
                    {selected ? (
                      <Check className="size-3.5 shrink-0 text-status-review" aria-hidden />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        ))}

        {!hasAnyModels && emptyNotice ? (
          <div className="px-3 py-5 text-center text-xs text-muted-foreground">{emptyNotice}</div>
        ) : !hasAnyModels ? (
          <div className="px-3 py-5 text-center text-xs text-muted-foreground">
            No eligible models configured yet. Add one in{" "}
            <NavButton
              to="/settings?tab=providers"
              onClick={() => handleOpenChange(false)}
              className="inline underline underline-offset-2 hover:text-foreground"
            >
              Providers
            </NavButton>
            .
          </div>
        ) : !hasVisibleResults ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            No models match “<span className="text-foreground">{query.trim()}</span>”.
          </div>
        ) : null}
      </div>

      {footerNote ? (
        <div className="shrink-0 border-t border-border-soft px-3.5 py-2 text-2xs text-faint">{footerNote}</div>
      ) : null}
    </>
  );

  if (isMobile) {
    return (
      <BottomSheet
        open={open}
        onOpenChange={handleOpenChange}
        slot="route-model-picker"
        fitContent
        returnFocus={resolveReturnFocus}
        bodyClassName="flex flex-col overflow-hidden p-0"
        header={
          <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border-soft pl-4 pr-1.5 pb-2.5 pt-0.5">
            <div className="min-w-0 flex-1 py-1">
              <BottomSheetTitle className="truncate text-sm font-semibold">{title}</BottomSheetTitle>
              {description ? (
                <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
              ) : null}
            </div>
            <BottomSheetClose
              aria-label="Close"
              className="flex size-11 shrink-0 items-center justify-center rounded-md text-chrome transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <X className="size-4" aria-hidden />
            </BottomSheetClose>
          </div>
        }
      >
        {pickerBody}
      </BottomSheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-slot="route-model-picker"
        onCloseAutoFocus={(event) => {
          const target = resolveReturnFocus();
          if (target?.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
        className="flex max-h-[min(36rem,85dvh)] flex-col gap-0 overflow-hidden p-0 sm:max-w-md"
      >
        <DialogHeader className="border-b border-border-soft py-3 pl-4 pr-12 text-left">
          <DialogTitle className="text-sm font-semibold">{title}</DialogTitle>
          {description ? (
            <DialogDescription className="text-xs text-muted-foreground">{description}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">Choose a model or inheritance option.</DialogDescription>
          )}
        </DialogHeader>
        {pickerBody}
      </DialogContent>
    </Dialog>
  );
}

const EMPTY_SET: ReadonlySet<string> = new Set();

function shortName(ref: string): string {
  return ref.slice(ref.lastIndexOf("/") + 1) || ref;
}

function sharedShortNames(groups: readonly ModelMenuGroup[]): ReadonlySet<string> {
  const providersByShort = new Map<string, Set<string>>();
  for (const group of groups) {
    for (const model of group.models) {
      const short = shortName(model.modelId);
      if (!short) continue;
      let set = providersByShort.get(short);
      if (!set) {
        set = new Set<string>();
        providersByShort.set(short, set);
      }
      set.add(group.provider);
    }
  }
  const shared = new Set<string>();
  for (const [short, set] of providersByShort) {
    if (set.size > 1) shared.add(short);
  }
  return shared;
}

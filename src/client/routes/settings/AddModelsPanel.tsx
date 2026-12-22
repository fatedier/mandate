import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RefreshCw, Search, X } from "lucide-react";
import { InlineError } from "@/components/ViewState";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/useIsMobile";
import { randomId } from "@/lib/random-id";
import { cn } from "@/lib/utils";
import type { ProviderModelCatalogItem } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import { DEFAULT_MODEL_INPUTS, fallbackCindyModelProtocol } from "@shared/settings";
import { groupCatalog } from "./provider-display";
import { ModelKindFilterBar } from "./ModelKindFilterBar";
import {
  countModelKinds,
  matchesModelKindFilter,
  resolveModelKindFilter,
  type ModelKindFilter
} from "./model-kind-filter";
import type { ModelForm } from "./provider-form";
import type { ProviderCatalog } from "./ProviderModels";
import type { FooterError } from "./settings-config";
import type { ProviderType } from "@shared/settings";

export type ModelInUseInfo = {
  /** Short tag label(s), e.g. "Default" or "Personal agent, Memory". */
  label: string;
  /** Full explanation shown on hover/assistive tech. */
  reason: string;
};

/** Why the picker opened by itself: a sign-in or a first save listed the
 *  provider's models, or a check of a provider not saved yet did. */
export type PickerAutoOpenReason = "signed-in" | "created" | "checked";

/**
 * Managing a provider's models, opened in place above its model list: the
 * provider's own list (searchable, grouped by vendor when it serves several),
 * models already added ticked and removable unless referenced by Routing or
 * Memory, bulk "Clear unused", and any id it doesn't list added by hand.
 * Saving writes the resulting model list at once and keeps the panel open on
 * failure so the user's picks are not lost.
 */
type AddModelsProps = {
  providerName: string;
  providerType: ProviderType;
  catalog: ProviderCatalog;
  existingModels: readonly ModelForm[];
  inUseById: ReadonlyMap<string, ModelInUseInfo>;
  /** Another write is on its way: Save waits for it. */
  locked: boolean;
  /** Non-null when auto-opened immediately after sign-in or initial save. */
  autoOpenReason?: PickerAutoOpenReason | null;
  onRefresh: () => void;
  onCancel: () => void;
  /** Saves the resulting model list and closes the dialog; rejects when the save fails. */
  onSave: (models: ModelForm[]) => Promise<void>;
  /** Ids it opens with picked (and searched for): a link to a model the
   *  provider no longer has. */
  initialIds?: readonly string[];
};

export function AddModelsPanel({ onSave, ...props }: AddModelsProps) {
  const [saving, setSaving] = useState(false);
  const save = async (models: ModelForm[]) => {
    setSaving(true);
    try {
      await onSave(models);
    } finally {
      setSaving(false);
    }
  };
  // Mounted per opening, and again for another linked model: each starts
  // with only what it was opened with.
  return <AddModelsBody key={(props.initialIds ?? []).join("\n")} {...props} saving={saving} onSave={save} />;
}

function AddModelsBody({
  providerName,
  providerType,
  catalog,
  existingModels,
  inUseById,
  locked,
  autoOpenReason = null,
  saving,
  onRefresh,
  onCancel,
  onSave,
  initialIds = []
}: AddModelsProps & { saving: boolean }) {
  const isMobile = useIsMobile();
  const returnFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null
  );
  useEffect(() => () => {
    const target = returnFocusRef.current;
    if (target?.isConnected && (!document.activeElement || document.activeElement === document.body)) {
      target.focus();
    }
  }, []);
  const existingIds = useMemo(
    () => new Set(existingModels.map((model) => model.modelId.trim())),
    [existingModels]
  );
  const [error, setError] = useState<FooterError | null>(null);
  const [query, setQuery] = useState(initialIds[0] ?? "");
  const [kindFilter, setKindFilter] = useState<ModelKindFilter>("all");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(new Set());
  // Picked as if added by hand: the list's own row when it shows the id.
  const [typed, setTyped] = useState<string[]>(() => initialIds.filter((id) => id !== "" && !existingIds.has(id)));
  const [byId, setById] = useState("");

  const listed = useMemo(() => new Set(catalog.models.map((item) => item.id)), [catalog.models]);
  // Re-filter against current existingIds and inUseById so a background reload
  // marking a model in use can never be overridden by a stale untick.
  const effectiveRemoved = useMemo(() => {
    const next = new Set<string>();
    for (const id of removedIds) {
      if (existingIds.has(id) && !inUseById.has(id)) next.add(id);
    }
    return next;
  }, [removedIds, existingIds, inUseById]);

  const kindCounts = useMemo(() => countModelKinds(catalog.models), [catalog.models]);
  const activeKindFilter = resolveModelKindFilter(kindFilter, kindCounts);

  const needle = query.trim().toLowerCase();
  const matches = (id: string, kind?: ProviderModelCatalogItem["kind"]) =>
    matchesModelKindFilter(kind, activeKindFilter)
    && (!needle
      || id.toLowerCase().includes(needle)
      || (kind === "decision" && "decision".includes(needle))
      || (kind === "embedding" && "embedding".includes(needle)));
  const groups = groupCatalog(catalog.models.filter((item) => matches(item.id, item.kind)), providerType);
  // An id added by hand that the list shows (after a Refresh) is that row.
  const chosenInList = (id: string) => picked.has(id) || typed.includes(id);
  const typedShown = typed.filter((id) => !existingIds.has(id) && !listed.has(id) && matches(id));
  const candidate = byId.trim();
  const canAddById = candidate !== "" && !existingIds.has(candidate) && !listed.has(candidate) && !typed.includes(candidate);

  // Kept existing models preserve all their saved properties (protocol, kind,
  // price, cache lifetime, capability toggles).
  const keptExisting = existingModels.filter((model) => !effectiveRemoved.has(model.modelId.trim()));
  // What Save adds, as the list stands now: a pick the refreshed list
  // no longer has is not counted, and nothing is added twice.
  const addedModels: ModelForm[] = [
    ...catalog.models.filter((item) => !existingIds.has(item.id) && chosenInList(item.id)).map((item) => modelFromCatalog(item, providerType)),
    ...typed.filter((id) => !existingIds.has(id) && !listed.has(id)).map((id) => modelFromId(id, providerType))
  ];
  const nextModels = [...keptExisting, ...addedModels];
  const addedCount = addedModels.length;
  const removedCount = existingModels.length - keptExisting.length;
  const hasChanges = addedCount > 0 || removedCount > 0;
  const selectedCount = nextModels.length;

  // Bulk clear only unticks unused models visible/represented in the picker so
  // loading or failed catalog fetches never silently wipe unseen models.
  const clearableExisting = existingModels
    .map((model) => model.modelId.trim())
    .filter((id) => listed.has(id) && !effectiveRemoved.has(id) && !inUseById.has(id));
  const clearableCount = clearableExisting.length + addedCount;
  const keptInUseCount = keptExisting.filter((model) => inUseById.has(model.modelId.trim())).length;

  const hasExisting = existingModels.length > 0;
  const isAutoPrompt = Boolean(autoOpenReason) && !hasExisting;
  const title = isAutoPrompt ? "Select models" : hasExisting ? "Manage models" : "Add models";
  const subtitle = isAutoPrompt
    ? autoOpenReason === "checked"
      ? `It works — pick the models to add, then save ${providerName}.`
      : `Pick models to enable for ${providerName}.`
    : null;

  const toggle = (id: string) => {
    if (existingIds.has(id)) {
      if (inUseById.has(id)) return;
      setRemovedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      return;
    }
    if (typed.includes(id)) {
      setTyped((prev) => prev.filter((item) => item !== id));
      return;
    }
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const clearAllUnused = () => {
    if (saving || clearableCount === 0) return;
    if (clearableExisting.length > 0) {
      setRemovedIds((prev) => {
        const next = new Set(prev);
        for (const id of clearableExisting) next.add(id);
        return next;
      });
    }
    setPicked(new Set());
    setTyped([]);
  };

  // The picks are frozen while the save is on its way: one made then
  // would be closed away unsaved.
  const addById = () => {
    if (!canAddById || saving) return;
    setTyped((prev) => [...prev, candidate]);
    setById("");
  };

  const finish = async () => {
    if (!hasChanges) return;
    setError(null);
    try {
      await onSave(nextModels);
    } catch (err) {
      setError({ message: "Couldn't save.", detail: errorText(err) });
    }
  };

  const diffParts: string[] = [];
  if (addedCount > 0) diffParts.push(`+${addedCount} added`);
  if (removedCount > 0) diffParts.push(`−${removedCount} removed`);

  const saveLabel = saving
    ? removedCount === 0
      ? "Adding…"
      : "Saving…"
    : !hasChanges
      ? hasExisting
        ? "Save changes"
        : isAutoPrompt
          ? "Select models"
          : "Add models"
      : addedCount > 0 && removedCount === 0
        ? `Add ${addedCount} ${addedCount === 1 ? "model" : "models"}`
        : addedCount === 0 && removedCount > 0
          ? `Remove ${removedCount} ${removedCount === 1 ? "model" : "models"}`
          : `Save (${selectedCount} ${selectedCount === 1 ? "model" : "models"})`;

  const searchRow = (
    <div className={cn("flex shrink-0 items-center gap-2", isMobile && "border-b border-border-soft px-3.5 py-2")}>
      <div className="relative flex min-w-0 flex-1 items-center">
        <Search className="pointer-events-none absolute left-2.5 size-3.5 text-chrome" aria-hidden />
        <input
          type="search"
          value={query}
          aria-label="Search models"
          placeholder={`Search ${catalog.models.length} models`}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          // 16px on touch prevents iOS Safari from auto-zooming on focus and
          // shrinking visualViewport further while the soft keyboard is up.
          className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-2 text-sm outline-none placeholder:text-chrome focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9 pointer-coarse:text-base [&::-webkit-search-cancel-button]:hidden"
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <Button variant="ghost" size="xs" onClick={onRefresh}>
        <RefreshCw className="size-3.5" />
        <span>Refresh</span>
      </Button>
    </div>
  );

  const filterAndSummary = (
    <>
      <ModelKindFilterBar
        counts={kindCounts}
        value={activeKindFilter}
        onChange={setKindFilter}
        className="shrink-0"
      />
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 text-2xs text-faint">
        <p className="min-w-0">
          <span>{catalogLine(catalog.source, providerName, providerType)}</span>
          {catalog.models.length > 0 || selectedCount > 0 ? (
            <span data-slot="picker-selection-summary" className="ml-1.5 text-muted-foreground">
              · {selectedCount} selected{catalog.models.length > 0 ? ` of ${catalog.models.length}` : ""}
              {diffParts.length > 0 ? ` (${diffParts.join(" · ")})` : ""}
            </span>
          ) : null}
        </p>
        {hasExisting || clearableCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-6 px-1.5 text-2xs text-destructive hover:bg-destructive/10 hover:text-destructive disabled:text-faint"
            disabled={clearableCount === 0 || saving}
            onClick={clearAllUnused}
          >
            {keptInUseCount > 0 ? `Clear unused (${clearableCount})` : `Clear all (${clearableCount})`}
          </Button>
        ) : null}
      </div>
    </>
  );

  const catalogList = (
    <>
      {typedShown.length > 0 ? (
        <Group label="Added by id" count={typedShown.length}>
          {typedShown.map((id) => (
            <CatalogRow key={id} id={id} checked frozen={saving} onToggle={() => setTyped((prev) => prev.filter((item) => item !== id))} />
          ))}
        </Group>
      ) : null}
      {groups.map((group) => (
        <Group key={group.label || "all"} label={group.label} count={group.items.length}>
          {group.items.map((item) => {
            const isExisting = existingIds.has(item.id);
            const inUse = isExisting ? inUseById.get(item.id) : undefined;
            const removing = isExisting && effectiveRemoved.has(item.id);
            const checked = isExisting ? !removing : chosenInList(item.id);
            return (
              <CatalogRow
                key={item.id}
                id={item.id}
                kind={item.kind}
                added={isExisting && !removing && !inUse}
                removing={removing}
                inUse={inUse}
                checked={checked}
                frozen={saving}
                onToggle={() => toggle(item.id)}
              />
            );
          })}
        </Group>
      ))}
      {groups.length === 0 || (groups.length === 1 && groups[0]!.items.length === 0) ? (
        typedShown.length === 0 ? <p className="px-1.5 py-2 text-xs text-chrome">No models match.</p> : null
      ) : null}
    </>
  );

  const customModelRow = (
    <div className={cn("flex shrink-0 items-center gap-2", isMobile && "mt-2 border-t border-border-soft pt-2.5 pb-1")}>
      <input
        data-custom-model
        value={byId}
        disabled={saving}
        aria-label="Model id"
        placeholder="Not listed? Add by id"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 font-mono text-xs outline-none placeholder:font-sans placeholder:text-chrome focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9 pointer-coarse:text-base"
        onChange={(event) => setById(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            addById();
          }
        }}
      />
      <Button variant="outline" size="xs" disabled={!canAddById || saving} onClick={addById}>Add</Button>
    </div>
  );

  if (isMobile) {
    const mobilePanel = (
      <div
        data-slot="add-models-panel"
        role="group"
        aria-label={title}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !saving) {
            event.stopPropagation();
            onCancel();
          }
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        {searchRow}
        {/* On phones, keep only the search bar and action footer pinned so the
            soft keyboard cannot squeeze the model list to 0px; filter pills,
            selection summary, and custom-id input scroll smoothly with the list. */}
        <div
          data-slot="add-models-scroll"
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-3.5 py-2"
        >
          {subtitle ? <p className="shrink-0 text-xs text-muted-foreground">{subtitle}</p> : null}
          {filterAndSummary}
          <div className="-mx-1 px-1">{catalogList}</div>
          {customModelRow}
        </div>
        {error ? (
          <InlineError detail={error.detail} className="shrink-0 px-3.5 pt-2">
            {error.message}
          </InlineError>
        ) : null}
        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border-soft px-3.5 py-2 pointer-coarse:gap-3">
          <Button variant="outline" size="sm" disabled={saving} onClick={onCancel}>
            {isAutoPrompt ? "Skip for now" : "Cancel"}
          </Button>
          <Button
            size="sm"
            variant={addedCount === 0 && removedCount > 0 ? "destructive" : "default"}
            disabled={!hasChanges || saving || locked}
            onClick={() => void finish()}
          >
            {saveLabel}
          </Button>
        </div>
      </div>
    );
    return (
      <BottomSheet
        open
        dismissible={!saving}
        onOpenChange={(open) => {
          if (!open && !saving) onCancel();
        }}
        onEscapeKeyDown={(event) => {
          if (saving) event.preventDefault();
        }}
        fullOnly
        slot="add-models-sheet"
        returnFocus={() => returnFocusRef.current}
        bodyClassName="flex flex-col overflow-hidden p-0"
        header={
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-soft pl-4 pr-1.5 pb-1.5 pt-0.5">
            <BottomSheetTitle className="truncate text-sm font-semibold">{title}</BottomSheetTitle>
            <BottomSheetClose
              aria-label="Close"
              disabled={saving}
              className="flex size-11 shrink-0 items-center justify-center rounded-md text-chrome transition-colors hover:bg-sel hover:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <X className="size-4" aria-hidden />
            </BottomSheetClose>
          </div>
        }
      >
        {mobilePanel}
      </BottomSheet>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-slot="add-models-panel"
        onEscapeKeyDown={(event) => {
          if (saving) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (saving) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (saving) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef.current;
          if (target?.isConnected && (!document.activeElement || document.activeElement === document.body || document.activeElement === target)) {
            event.preventDefault();
            target.focus();
          }
        }}
        className="flex max-h-[min(84dvh,660px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[560px]"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border-soft px-5 py-3.5">
          <div className="min-w-0">
            <DialogTitle className="text-sm font-semibold leading-snug">{title}</DialogTitle>
            {subtitle ? (
              <DialogDescription className="mt-0.5 text-xs text-muted-foreground">{subtitle}</DialogDescription>
            ) : (
              <DialogDescription className="truncate text-2xs text-faint">{providerName}</DialogDescription>
            )}
          </div>
          <button
            type="button"
            aria-label="Close"
            disabled={saving}
            onClick={onCancel}
            className="hit relative flex size-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/45 focus-visible:outline-hidden disabled:pointer-events-none disabled:opacity-40"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        <div className="flex shrink-0 flex-col gap-2.5 border-b border-border-soft px-5 py-3">
          {searchRow}
          {filterAndSummary}
        </div>

        <div data-slot="add-models-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-2">
          {catalogList}
        </div>

        <div className="flex shrink-0 flex-col gap-3 border-t border-border-soft bg-panel/60 px-5 py-3">
          {customModelRow}
          {/* Save, below it, is the way to try again. */}
          {error ? (
            <InlineError detail={error.detail} className="shrink-0">
              {error.message}
            </InlineError>
          ) : null}
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            <Button variant="outline" size="sm" disabled={saving} onClick={onCancel}>
              {isAutoPrompt ? "Skip for now" : "Cancel"}
            </Button>
            <Button
              size="sm"
              variant={addedCount === 0 && removedCount > 0 ? "destructive" : "default"}
              disabled={!hasChanges || saving || locked}
              onClick={() => void finish()}
            >
              {saveLabel}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Group({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  return (
    <div className="flex flex-col">
      {label ? (
        <div data-catalog-group className="flex items-center gap-1.5 px-1.5 pb-1 pt-2.5 text-2xs font-semibold text-muted-foreground">
          {label}
          <span className="num font-normal text-faint">{count}</span>
        </div>
      ) : null}
      {children}
    </div>
  );
}

function CatalogRow({ id, kind, checked, added, removing, inUse, frozen, onToggle }: {
  id: string;
  kind?: ProviderModelCatalogItem["kind"];
  checked: boolean;
  added?: boolean;
  removing?: boolean;
  inUse?: ModelInUseInfo;
  /** Save is on its way. */
  frozen: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      data-catalog-item={id}
      title={inUse?.reason}
      // A 44px row on a touch screen.
      className="flex min-h-8 cursor-pointer items-center gap-2.5 rounded px-1.5 py-1 transition-colors hover:bg-sel has-[:disabled]:cursor-default has-[:disabled]:hover:bg-transparent pointer-coarse:min-h-11"
    >
      <input
        type="checkbox"
        className="h-3.5 w-3.5 shrink-0 accent-primary"
        checked={checked}
        disabled={Boolean(inUse) || frozen}
        onChange={onToggle}
      />
      <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn("min-w-0 truncate font-mono text-xs", removing && "text-muted-foreground line-through")}>{id}</span>
          {kind === "decision" ? (
            <span className="shrink-0 rounded bg-sel px-1.5 py-px text-2xs font-medium text-muted-foreground">Decision</span>
          ) : kind === "embedding" ? (
            <span className="shrink-0 rounded bg-status-review/15 px-1.5 py-px text-2xs font-medium text-status-review">Embedding</span>
          ) : null}
        </span>
        {inUse ? (
          <span
            data-slot="catalog-in-use"
            className="max-w-full truncate rounded bg-sel px-1.5 py-px text-2xs text-muted-foreground"
          >
            In use · {inUse.label}
          </span>
        ) : removing ? (
          <span className="shrink-0 text-2xs text-destructive">removing</span>
        ) : added ? (
          <span className="shrink-0 text-2xs text-faint">added</span>
        ) : null}
      </span>
    </label>
  );
}

/** An id the provider doesn't list: image input and reasoning on. */
function modelFromId(modelId: string, providerType: ProviderType): ModelForm {
  return {
    id: randomId(),
    modelId,
    input: [...DEFAULT_MODEL_INPUTS],
    supportsReasoning: true,
    protocol: providerType === "cindy" ? fallbackCindyModelProtocol(modelId) : "responses",
    kind: "chat"
  };
}

/** A listed model as a row: on unless its list declares otherwise. */
function modelFromCatalog(item: ProviderModelCatalogItem, providerType: ProviderType): ModelForm {
  return {
    id: randomId(),
    modelId: item.id,
    input: item.input.includes("image") ? [...DEFAULT_MODEL_INPUTS] : ["text"],
    supportsReasoning: item.supportsReasoning !== false,
    protocol: providerType === "cindy" ? (item.protocol ?? fallbackCindyModelProtocol(item.id)) : "responses",
    kind: item.kind === "decision" ? "decision" : item.kind === "embedding" ? "embedding" : "chat"
  };
}

/** Where the list came from. A ChatGPT plan or Cindy account lists its models,
 *  and a list still on its way, or one a new provider cannot ask for yet, is
 *  not a provider that listed nothing. */
function catalogLine(source: string, providerName: string, providerType: ProviderType): string {
  switch (source) {
    case "live": return `Listed by ${providerName}.`;
    case "plan": return providerType === "cindy" ? "From your Cindy account." : "From your ChatGPT plan.";
    case "loading": return `Asking ${providerName} for its models…`;
    case "unsaved": return "Save to load catalog, or add by ID.";
    default: return `${providerName} didn't list its models — add one by id.`;
  }
}

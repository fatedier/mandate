import { useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import {
  DndContext,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier
} from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS as DndCSS } from "@dnd-kit/utilities";
import { ChevronRight, GripVertical, Plus, Search, Sparkles } from "lucide-react";
import { AcpQuotaRailText } from "@/components/AcpQuota";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { motionAllowed } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { markLetter, providerGroupLabel, providerGroupOf, providerTypeLabel, type ProviderGroup } from "./provider-display";
import {
  PROVIDER_STATUS_CHIP,
  providerDisplayName,
  providerStatus,
  serializeProviderForm,
  type ProviderCard
} from "./provider-form";
import { ProviderMark } from "./ProviderMark";
import type { ProviderCheckState } from "./useProviderChecks";

const TONE_DOT: Record<"ready" | "attention" | "idle" | "failed", string> = {
  ready: "bg-live",
  attention: "bg-status-review",
  idle: "bg-faint/60",
  failed: "bg-destructive"
};

const restrictToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });

/** No drag-mode announcements: the handle's arrow keys and the provider's
 *  menu move a provider without a drag. */
const QUIET_DND = {
  announcements: {
    onDragStart: () => undefined,
    onDragMove: () => undefined,
    onDragOver: () => undefined,
    onDragEnd: () => undefined,
    onDragCancel: () => undefined
  },
  screenReaderInstructions: { draggable: "" }
};

function isDragHandleTarget(target: EventTarget | null): boolean {
  return (
    target !== null &&
    typeof (target as { closest?: unknown }).closest === "function" &&
    Boolean((target as Element).closest("[data-drag-handle]"))
  );
}

/** A mouse drags by the handle only: a click anywhere else on the row opens
 *  the provider, and a slightly moving click must not start a drag. */
class HandleMouseSensor extends MouseSensor {
  static override activators = [
    {
      eventName: "onMouseDown" as const,
      handler: ({ nativeEvent }: { nativeEvent: MouseEvent }) => nativeEvent.button === 0 && isDragHandleTarget(nativeEvent.target)
    }
  ];
}

export type RailSelection = { kind: "all" } | { kind: "provider"; cardId: string } | null;

/** What the search finds in a provider: its name, its type, or its models
 *  (listed under it when the name itself does not match). */
function searchProvider(card: ProviderCard, needle: string): { matches: boolean; modelHits: string[] } {
  if (!needle) return { matches: true, modelHits: [] };
  const form = card.form;
  const named = providerDisplayName(form).toLowerCase().includes(needle)
    || providerTypeLabel(form.type, form.acpPreset).toLowerCase().includes(needle);
  const modelHits = form.models.map((model) => model.modelId.trim()).filter((id) => id && id.toLowerCase().includes(needle));
  return { matches: named || modelHits.length > 0, modelHits: named ? [] : modelHits };
}

/**
 * Settings › Providers' list: a search over providers and their models, All
 * models, then the providers in two groups, each in the user's order. On fine
 * pointers (mouse), a saved provider is dragged within its group by its left
 * handle. On phones and touch screens, the left handle is omitted and a
 * deliberate 350ms long-press on a row drags it within its group while quick
 * swipes keep scrolling natively. Nothing moves while the search filters the
 * list or another write is on its way.
 */
export function ProviderRail({
  cards,
  checks,
  selection,
  query,
  totalModels,
  stacked,
  locked,
  navLocked = false,
  onQueryChange,
  onSelectAll,
  onSelect,
  onJumpToModel,
  onAdd,
  onReorder,
  checkOf
}: {
  cards: ProviderCard[];
  checks: Record<string, ProviderCheckState>;
  selection: RailSelection;
  query: string;
  totalModels: number;
  /** One column (a phone, a narrow split): rows lead to a page of their own. */
  stacked: boolean;
  /** Another write is on its way: nothing reorders. */
  locked: boolean;
  /** A model save is in flight: keep the current provider mounted until it settles. */
  navLocked?: boolean;
  onQueryChange: (query: string) => void;
  onSelectAll: () => void;
  onSelect: (card: ProviderCard) => void;
  onJumpToModel: (card: ProviderCard, modelId: string) => void;
  onAdd: () => void;
  /** The group's cards in their new order (card ids). */
  onReorder: (group: ProviderGroup, orderedCardIds: string[]) => void;
  checkOf: (checks: Record<string, ProviderCheckState>, card: ProviderCard) => ProviderCheckState | undefined;
}) {
  const isCoarse = useMediaQuery("(pointer: coarse)");

  const needle = query.trim().toLowerCase();
  const searching = needle !== "";
  const groups = (["acp", "api"] as const).map((group) => {
    const members = cards.filter((card) => providerGroupOf(card.form) === group);
    const shown = members
      .map((card) => ({ card, ...searchProvider(card, needle) }))
      .filter((item) => item.matches);
    return { group, members, shown };
  });
  const nothingMatches = searching && groups.every((group) => group.shown.length === 0);
  const savedCount = cards.filter((card) => card.baseline !== null).length;

  return (
    <aside
      data-slot="provider-rail"
      // The jump target for a provider setting's search hit: the list's top flashes.
      id="setting-providers"
      className={cn(
        "flex min-w-0 scroll-mt-4 flex-col overflow-hidden rounded-lg border border-border-soft bg-panel",
        !stacked && "sticky top-0 max-h-[calc(100dvh-180px)]"
      )}
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border-soft p-2">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2 size-3.5 text-chrome" aria-hidden />
          <input
            type="search"
            value={query}
            aria-label="Search providers and models"
            placeholder="Search"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="h-7 w-full rounded-md border border-border bg-background pl-7 pr-2 text-xs outline-none placeholder:text-chrome focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9 [&::-webkit-search-cancel-button]:hidden"
            onChange={(event) => onQueryChange(event.target.value)}
          />
        </div>
        <Button
          size="xs"
          disabled={navLocked}
          onClick={onAdd}
          aria-label="Add provider"
          title="Add provider"
          className="shrink-0"
        >
          <Plus className="size-3.5" />
          <span>Add</span>
        </Button>
      </div>
      <div
        data-slot="provider-rail-list"
        className={cn("p-1.5", !stacked && "min-h-0 overflow-y-auto overscroll-contain")}
      >
        <RailRow
          selected={selection?.kind === "all"}
          stacked={stacked}
          disabled={navLocked}
          slot="provider-rail-all"
          mark={
            <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-lg border border-border-soft bg-sel text-chrome">
              <Sparkles className="size-3.5" />
            </span>
          }
          name="All models"
          sub={`${totalModels} ${totalModels === 1 ? "model" : "models"} · ${savedCount} ${savedCount === 1 ? "provider" : "providers"}`}
          onClick={onSelectAll}
        />
        {groups.map(({ group, members, shown }) => {
          if (shown.length === 0) return null;
          const savedShown = shown.map((item) => item.card).filter((card) => card.baseline !== null);
          const groupHasMultipleSaved = savedShown.length > 1;
          const groupDragActive = !searching && !locked && !navLocked && groupHasMultipleSaved;
          return (
            <RailGroup
              key={group}
              group={group}
              count={members.length}
              sortable={savedShown}
              reorderable={groupDragActive}
              onReorder={onReorder}
            >
              {shown.map(({ card, modelHits }, index) => {
                const saved = card.baseline !== null;
                const canMoveRow = !searching && !locked && !navLocked && saved;
                const isFirst = index === 0;
                const isLast = index === shown.length - 1 || shown[index + 1]?.card.baseline === null;
                return (
                  <ProviderRailItem
                    key={card.form.id}
                    card={card}
                    check={checkOf(checks, card)}
                    selected={selection?.kind === "provider" && selection.cardId === card.form.id}
                    stacked={stacked}
                    isCoarse={isCoarse}
                    navLocked={navLocked}
                    showHandle={!isCoarse && !searching && saved}
                    dragEnabled={groupDragActive && saved}
                    reorderable={canMoveRow}
                    isFirst={isFirst}
                    isLast={isLast}
                    modelHits={modelHits}
                    onSelect={() => onSelect(card)}
                    onJumpToModel={(modelId) => onJumpToModel(card, modelId)}
                    onMove={(delta) => {
                      const ids = members.filter((member) => member.baseline !== null).map((member) => member.form.id);
                      const from = ids.indexOf(card.form.id);
                      const to = from + delta;
                      if (from < 0 || to < 0 || to >= ids.length) return;
                      onReorder(group, arrayMove(ids, from, to));
                    }}
                  />
                );
              })}
            </RailGroup>
          );
        })}
        {cards.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
            <p className="text-xs text-muted-foreground">No providers configured.</p>
          </div>
        ) : nothingMatches ? (
          <p className="px-2 py-3 text-xs text-chrome">Nothing matches &ldquo;{query.trim()}&rdquo;.</p>
        ) : null}
      </div>
    </aside>
  );
}

function RailGroup({
  group,
  count,
  sortable,
  reorderable,
  onReorder,
  children
}: {
  group: ProviderGroup;
  count: number;
  /** The group's saved providers shown, in order: the ones that can move. */
  sortable: ProviderCard[];
  reorderable: boolean;
  onReorder: (group: ProviderGroup, orderedCardIds: string[]) => void;
  children: ReactNode;
}) {
  // Desktop mouse drags by the left handle; touch activates on a deliberate
  // 350ms/8px long-press so quick vertical swipes keep scrolling natively.
  const sensors = useSensors(
    useSensor(HandleMouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 350, tolerance: 8 } })
  );
  const ids = sortable.map((card) => card.form.id);
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!reorderable || !over || active.id === over.id) return;
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    onReorder(group, arrayMove(ids, from, to));
  };
  return (
    <div data-slot="provider-rail-group" data-group={group} className="flex flex-col">
      <div className="flex items-center justify-between px-2 pb-1 pt-3">
        <span className="label-group text-chrome">{providerGroupLabel(group)}</span>
        <span className="num text-2xs text-faint">{count}</span>
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        accessibility={QUIET_DND}
        onDragEnd={onDragEnd}
      >
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          <div className="flex flex-col gap-px">{children}</div>
        </SortableContext>
      </DndContext>
    </div>
  );
}

function ProviderRailItem({
  card,
  check,
  selected,
  stacked,
  isCoarse,
  navLocked,
  showHandle,
  dragEnabled,
  reorderable,
  isFirst,
  isLast,
  modelHits,
  onSelect,
  onJumpToModel,
  onMove
}: {
  card: ProviderCard;
  check: ProviderCheckState | undefined;
  selected: boolean;
  stacked: boolean;
  isCoarse: boolean;
  navLocked: boolean;
  showHandle: boolean;
  dragEnabled: boolean;
  reorderable: boolean;
  isFirst: boolean;
  isLast: boolean;
  modelHits: string[];
  onSelect: () => void;
  onJumpToModel: (modelId: string) => void;
  onMove: (delta: -1 | 1) => void;
}) {
  const form = card.form;
  const displayName = providerDisplayName(form);
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: form.id,
    disabled: !dragEnabled
  });
  const handleRef = useRef<HTMLButtonElement>(null);
  const status = providerStatus(card, check);
  const chip = PROVIDER_STATUS_CHIP[status];
  const count = form.models.length;
  const enabledCount = form.models.filter((model) => model.enabled !== false).length;
  const countLabel = enabledCount < count
    ? `${enabledCount}/${count} models`
    : `${count} ${count === 1 ? "model" : "models"}`;
  const unsaved = card.baseline !== null && serializeProviderForm(card.form) !== serializeProviderForm(card.baseline);
  // A state worth saying beats the count: a failing check, a sign-in to redo,
  // no key yet, or a provider not saved.
  const statusWorthSaying = chip.tone === "failed" || chip.tone === "attention" || status === "not-saved" || status === "no-key" || status === "no-command" || status === "signed-out";
  const style: CSSProperties = {
    transform: DndCSS.Transform.toString(transform),
    transition: motionAllowed() ? transition : undefined
  };
  const onHandleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!reorderable) return;
    const delta = event.key === "ArrowUp" && !isFirst ? -1 : event.key === "ArrowDown" && !isLast ? 1 : 0;
    if (delta === 0) return;
    event.preventDefault();
    onMove(delta);
    requestAnimationFrame(() => handleRef.current?.focus({ preventScroll: true }));
  };
  const rowContent = (
    <>
      <ProviderMark letter={markLetter(displayName)} size="md" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[chip.tone])} />
          <span className="truncate text-xs font-medium">{displayName}</span>
          {unsaved ? (
            <span data-unsaved aria-label="Unsaved changes" className="block h-1.5 w-1.5 shrink-0 rounded-full bg-status-review" />
          ) : null}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-2xs text-faint">
          {statusWorthSaying ? (
            <span className={cn("truncate", chip.tone === "failed" && "text-destructive", chip.tone === "attention" && "text-status-review")}>{chip.label}</span>
          ) : (
            <span className="num truncate">{countLabel}</span>
          )}
          {card.baseline && form.originalName ? <AcpQuotaRailText providerName={form.originalName} /> : null}
        </span>
      </span>
      {stacked ? <ChevronRight className="size-3.5 shrink-0 text-chrome" aria-hidden /> : null}
    </>
  );
  return (
    <div
      ref={setNodeRef}
      style={style}
      data-rail-item={form.originalName || displayName}
      data-dragging={isDragging ? "true" : undefined}
      onContextMenu={isCoarse && dragEnabled ? (event) => event.preventDefault() : undefined}
      className={cn(
        "group/rail relative flex flex-col rounded-md",
        dragEnabled && "[-webkit-touch-callout:none] select-none",
        isDragging && "z-10 scale-[1.01] bg-panel shadow-popover ring-1 ring-status-review/45"
      )}
    >
      <div
        {...(dragEnabled ? listeners : {})}
        className={cn(
          "flex min-w-0 items-center rounded-md",
          selected ? "bg-sel" : "hover:bg-nav-hover"
        )}
      >
        {showHandle ? (
          <button
            ref={handleRef}
            type="button"
            data-drag-handle
            aria-label={`Reorder ${displayName}`}
            aria-disabled={!reorderable || undefined}
            title="Drag to reorder · Arrow keys to move"
            onKeyDown={onHandleKeyDown}
            className={cn(
              "flex w-4 shrink-0 touch-none items-center justify-center self-stretch rounded-sm text-faint transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:hidden",
              reorderable ? "cursor-grab active:cursor-grabbing" : "cursor-default opacity-40",
              stacked ? "opacity-100" : "opacity-0 group-hover/rail:opacity-100"
            )}
          >
            <GripVertical aria-hidden className="size-3" />
          </button>
        ) : !isCoarse ? (
          <span aria-hidden className="w-4 shrink-0 pointer-coarse:hidden" />
        ) : null}
        <button
          type="button"
          data-provider-row={form.originalName || displayName}
          aria-current={selected ? "true" : undefined}
          disabled={navLocked}
          className={cn(
            "flex min-h-11 min-w-0 flex-1 items-center gap-2.5 py-1.5 pr-2 text-left disabled:cursor-default disabled:opacity-60",
            isCoarse ? "pl-2.5" : "pointer-coarse:pl-2.5"
          )}
          onClick={onSelect}
        >
          {rowContent}
        </button>
      </div>
      {modelHits.map((modelId) => (
        <button
          key={modelId}
          type="button"
          data-model-hit={modelId}
          disabled={navLocked}
          className="ml-[46px] truncate rounded px-1.5 py-0.5 text-left font-mono text-2xs text-status-review hover:bg-sel disabled:cursor-default disabled:opacity-60 pointer-coarse:ml-[42px] pointer-coarse:min-h-9"
          onClick={() => onJumpToModel(modelId)}
        >
          {modelId}
        </button>
      ))}
    </div>
  );
}

function RailRow({ selected, stacked, disabled, slot, mark, name, sub, onClick }: {
  selected: boolean;
  stacked: boolean;
  disabled?: boolean;
  slot: string;
  mark: ReactNode;
  name: string;
  sub: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-slot={slot}
      aria-current={selected ? "true" : undefined}
      disabled={disabled}
      className={cn(
        "flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-md py-1.5 pl-4 pr-2 text-left disabled:cursor-default disabled:opacity-60 pointer-coarse:pl-2.5",
        selected ? "bg-sel" : "hover:bg-nav-hover"
      )}
      onClick={onClick}
    >
      {mark}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium">{name}</span>
        <span className="num mt-0.5 block truncate text-2xs text-faint">{sub}</span>
      </span>
      {stacked ? <ChevronRight className="size-3.5 shrink-0 text-chrome" aria-hidden /> : null}
    </button>
  );
}

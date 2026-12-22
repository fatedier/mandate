import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS as DndCSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowRight, ArrowUp, ChevronDown, Copy, GripVertical, MoreHorizontal, Plus, Trash2, X } from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { motionAllowed } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { markLetter } from "./provider-display";
import { ProviderMark } from "./ProviderMark";
import { RouteModelPicker } from "./RouteModelPicker";
import {
  adaptStepForModel,
  effortShortLabel,
  formatModelRefLabel,
  isAcpModelRef,
  isDecisionModelRef,
  modelMenuGroups,
  modelSupportsReasoning,
  moveStep,
  splitModelRef,
  stepEffortShown,
  stepTakesTier,
  stepTierLabel,
  tierKept,
  withoutTier,
  type RouteStep
} from "./routing-form";
import {
  REASONING_EFFORT_OPTIONS,
  serviceTierOptionsFor,
  type ReasoningEffort,
  type ServiceTier,
  type SettingsConfigResponse
} from "@shared/settings";

/** From this many fallbacks on, the chain says what a long one costs. */
const LONG_CHAIN_FALLBACKS = 4;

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

const DROP_ANIMATION = { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" };

export interface CopyChainSource {
  id: string;
  label: string;
  steps: RouteStep[];
}

interface Point {
  x: number;
  y: number;
}

interface SlotRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function pointerPointOf(event: Event): Point | null {
  const touch = (event as TouchEvent).touches?.[0] ?? (event as TouchEvent).changedTouches?.[0];
  if (touch && Number.isFinite(touch.clientX) && Number.isFinite(touch.clientY)) {
    return { x: touch.clientX, y: touch.clientY };
  }
  if ("clientX" in event && "clientY" in event) {
    const { clientX, clientY } = event as MouseEvent;
    if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
      return { x: clientX, y: clientY };
    }
  }
  return null;
}

function closestStepIdAtPoint(point: Point, slots: ReadonlyMap<string, SlotRect>): string | null {
  let bestId: string | null = null;
  let bestEdge = Number.POSITIVE_INFINITY;
  let bestCenter = Number.POSITIVE_INFINITY;
  for (const [id, rect] of slots) {
    if (rect.width <= 0 && rect.height <= 0) continue;
    const dx = Math.max(rect.left - point.x, 0, point.x - rect.right);
    const dy = Math.max(rect.top - point.y, 0, point.y - rect.bottom);
    const edge = Math.hypot(dx, dy);
    const center = Math.hypot(point.x - (rect.left + rect.width / 2), point.y - (rect.top + rect.height / 2));
    if (edge < bestEdge - 1e-6 || (Math.abs(edge - bestEdge) <= 1e-6 && center < bestCenter)) {
      bestEdge = edge;
      bestCenter = center;
      bestId = id;
    }
  }
  return bestId;
}

function snapshotStepSlotRects(container: HTMLElement | null): Map<string, SlotRect> {
  const out = new Map<string, SlotRect>();
  if (!container) return out;
  for (const el of container.querySelectorAll<HTMLElement>("[data-sort-id]")) {
    const id = el.dataset.sortId;
    if (!id) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) continue;
    out.set(id, { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
  }
  return out;
}

/**
 * Vertical ordered failover stepper: numbered rows (#1, #2, ...) with inline
 * model picker, reasoning effort and service tier menus, desktop drag grip +
 * up/down/remove buttons, compact 2-row layout with a `⋯` step actions menu and
 * 350ms long-press drag reorder on mobile/touch, "Copy from…", and "+ Add
 * fallback". Every edit emits immediately via `onChange`.
 */
export function RouteChain({
  steps,
  config,
  routeLabel,
  decisions = false,
  decisionsOnly = false,
  allowAcp = true,
  allowEmpty = false,
  maxSteps,
  emptyLabel,
  emptyNoModelsNote,
  copySources = [],
  onChange,
  onNotice,
  onUndoableChange
}: {
  steps: RouteStep[];
  config: SettingsConfigResponse;
  routeLabel: string;
  decisions?: boolean;
  decisionsOnly?: boolean;
  allowAcp?: boolean;
  allowEmpty?: boolean;
  maxSteps?: number;
  emptyLabel?: string;
  emptyNoModelsNote?: ReactNode;
  copySources?: CopyChainSource[];
  onChange: (steps: RouteStep[]) => void;
  /** Optional non-blocking notice (e.g. effort auto-cleared on model change). */
  onNotice?: (message: string) => void;
  /** Called for destructive/bulk chain changes (remove step, copy from tier)
   *  with the previous steps so the parent can offer an Undo toast. */
  onUndoableChange?: (nextSteps: RouteStep[], previousSteps: RouteStep[], message: string) => void;
}) {
  const isMobile = useIsMobile();
  const isCoarse = useMediaQuery("(pointer: coarse)");
  const touchMode = isMobile || isCoarse;
  const [pickingFor, setPickingFor] = useState<{ mode: "replace"; index: number } | { mode: "add" } | null>(null);
  const lastPickRef = useRef<{ mode: "replace"; index: number } | { mode: "add" } | null>(null);
  const openPickerFor = (target: { mode: "replace"; index: number } | { mode: "add" }) => {
    lastPickRef.current = target;
    setPickingFor(target);
  };
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const chainRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<Point | null>(null);
  const dragSlotsRef = useRef<Map<string, SlotRect> | null>(null);

  const used = useMemo(() => new Set(steps.map((step) => step.model).filter(Boolean)), [steps]);
  const addGroups = useMemo(
    () => modelMenuGroups(config, used, undefined, { decisions, decisionsOnly, allowAcp }),
    [config, used, decisions, decisionsOnly, allowAcp]
  );
  const atCapacity = maxSteps !== undefined && steps.length >= maxSteps;
  const canAdd = !atCapacity && addGroups.some((group) => group.models.some((model) => !model.used));
  const removable = allowEmpty || steps.length > 1;
  const reorderable = maxSteps === undefined || maxSteps > 1;
  const canReorder = reorderable && steps.length > 1;
  const dragReorderable = canReorder;

  const eligibleCopySources = useMemo(() => {
    if (decisionsOnly || maxSteps === 1) return [];
    return copySources
      .map((src) => ({
        ...src,
        steps: src.steps
          .filter((s) => s.model && (allowAcp || !isAcpModelRef(config, s.model)))
          .map((s) => tierKept(config, s))
      }))
      .filter((src) => src.steps.length > 0);
  }, [copySources, decisionsOnly, maxSteps, allowAcp, config]);

  const stepIds = useMemo(() => {
    const seen = new Map<string, number>();
    return steps.map((step) => {
      const base = step.model || "__empty__";
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}#${count}`;
    });
  }, [steps]);

  // Desktop mouse drag activates after 5px movement. Touch drag activates on a
  // deliberate 350ms/8px long-press so quick vertical swipes keep scrolling
  // natively while holding a step lifts it for drag-to-reorder.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 350, tolerance: 8 } })
  );

  useEffect(() => {
    if (!dragReorderable) return;
    const kinds = ["mousedown", "mousemove", "mouseup", "touchstart", "touchmove", "touchend"] as const;
    const track = (event: Event) => {
      const point = pointerPointOf(event);
      if (point) pointerRef.current = point;
    };
    for (const kind of kinds) window.addEventListener(kind, track, true);
    return () => {
      for (const kind of kinds) window.removeEventListener(kind, track, true);
    };
  }, [dragReorderable]);

  const activeDragIndex = activeDragId === null ? -1 : stepIds.indexOf(activeDragId);
  const activeDragStep = activeDragIndex >= 0 ? steps[activeDragIndex] : undefined;

  const updateStep = (index: number, next: RouteStep) => {
    const kept = tierKept(config, next);
    onChange(steps.map((step, i) => (i === index ? kept : step)));
  };

  const replaceStepModel = (index: number, newModelRef: string) => {
    const prev = steps[index];
    if (!prev) return;
    const { step: adapted, notice } = adaptStepForModel(config, prev, newModelRef);
    onChange(steps.map((s, i) => (i === index ? adapted : s)));
    if (notice) onNotice?.(notice);
  };

  const move = (from: number, to: number) => onChange(moveStep(steps, from, to));

  const remove = (index: number) => {
    const removed = steps[index];
    if (!removed) return;
    const next = steps.filter((_, i) => i !== index);
    const modelLabel = removed.model ? formatModelRefLabel(config, removed.model) : "step";
    if (onUndoableChange) {
      onUndoableChange(next, steps, `Removed ${modelLabel} from ${routeLabel}`);
    } else {
      onChange(next);
    }
  };

  const copyFrom = (source: CopyChainSource) => {
    const next = source.steps.map((s) => ({ ...s }));
    if (onUndoableChange) {
      onUndoableChange(next, steps, `Copied chain from ${source.label}`);
    } else {
      onChange(next);
    }
  };

  const collisionDetection: CollisionDetection = (args) => {
    const liveSlots = new Map<string, SlotRect>();
    for (const container of args.droppableContainers) {
      if (container.disabled) continue;
      const rect = args.droppableRects.get(container.id);
      if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
      liveSlots.set(String(container.id), {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      });
    }
    if (liveSlots.size > 0) dragSlotsRef.current = liveSlots;
    const point = pointerRef.current;
    if (point && liveSlots.size > 0) {
      const hitId = closestStepIdAtPoint(point, liveSlots);
      if (hitId !== null) {
        const container = args.droppableContainers.find((c) => String(c.id) === hitId);
        if (container) {
          return [{ id: container.id, data: { droppableContainer: container, value: 0 } }];
        }
      }
    }
    return closestCenter(args);
  };

  const handleDragStart = (event: DragStartEvent) => {
    if (!dragReorderable) return;
    dragSlotsRef.current = snapshotStepSlotRects(chainRef.current);
    setActiveDragId(String(event.active.id));
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const slots = dragSlotsRef.current;
    dragSlotsRef.current = null;
    setActiveDragId(null);
    if (!dragReorderable) return;
    const activeId = String(event.active.id);
    const point = pointerRef.current;
    const overId =
      (point && slots && slots.size > 0 ? closestStepIdAtPoint(point, slots) : null) ??
      (event.over ? String(event.over.id) : null);
    if (!overId) return;
    const from = stepIds.indexOf(activeId);
    const to = stepIds.indexOf(overId);
    if (from >= 0 && to >= 0 && from !== to) move(from, to);
  };

  const handleDragCancel = () => {
    dragSlotsRef.current = null;
    setActiveDragId(null);
  };

  const pickerStep = pickingFor?.mode === "replace" ? steps[pickingFor.index] : undefined;

  return (
    <div data-slot="route-chain" className="flex flex-col gap-2">
      {maxSteps !== 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="label-micro text-faint">
            Failover · {steps.length}
          </span>
          {eligibleCopySources.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="xs" className="h-6 gap-1 px-2 text-2xs text-muted-foreground pointer-coarse:h-7">
                  <Copy className="size-3" aria-hidden />
                  <span>Copy from…</span>
                  <ChevronDown className="size-3 text-faint" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-52">
                <DropdownMenuLabel className="label-micro text-faint">
                  Replace chain with
                </DropdownMenuLabel>
                {eligibleCopySources.map((src) => {
                  const firstId = src.steps[0]?.model
                    ? splitModelRef(config, src.steps[0].model).modelId || src.steps[0].model
                    : "";
                  return (
                    <DropdownMenuItem
                      key={src.id}
                      onSelect={() => copyFrom(src)}
                      className="flex items-center justify-between gap-3 text-xs"
                    >
                      <span className="font-medium">{src.label}</span>
                      <span className="max-w-36 truncate font-mono text-2xs text-faint">
                        {firstId}
                        {src.steps.length > 1 ? ` +${src.steps.length - 1}` : ""}
                      </span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      ) : null}

      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
        accessibility={QUIET_DND}
      >
        <SortableContext items={stepIds} strategy={verticalListSortingStrategy}>
          <div
            ref={chainRef}
            className={
              touchMode
                ? "-mx-3.5 divide-y divide-border-soft border-y border-border-soft bg-background"
                : "flex flex-col gap-1.5"
            }
          >
            {steps.map((step, index) => {
              const id = stepIds[index]!;
              return (
                <SortableStepRow
                  key={id}
                  id={id}
                  step={step}
                  index={index}
                  count={steps.length}
                  config={config}
                  touchMode={touchMode}
                  canReorder={dragReorderable}
                  reorderable={reorderable}
                  removable={removable}
                  onPickModel={() => openPickerFor({ mode: "replace", index })}
                  onChangeStep={(next) => updateStep(index, next)}
                  onMove={(to) => move(index, to)}
                  onRemove={() => remove(index)}
                />
              );
            })}
          </div>
        </SortableContext>
        {typeof document !== "undefined"
          ? createPortal(
              <DragOverlay dropAnimation={motionAllowed() ? DROP_ANIMATION : null}>
                {activeDragStep ? (
                  <StepRowView
                    step={activeDragStep}
                    index={activeDragIndex}
                    count={steps.length}
                    config={config}
                    touchMode={touchMode}
                    canReorder={dragReorderable}
                    reorderable={reorderable}
                    removable={removable}
                    lifted
                  />
                ) : null}
              </DragOverlay>,
              document.body
            )
          : null}
      </DndContext>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        {!atCapacity && !(steps.length === 0 && !canAdd && emptyNoModelsNote) ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-add-step
            disabled={!canAdd}
            onClick={() => openPickerFor({ mode: "add" })}
            className="gap-1.5 border-dashed"
          >
            <Plus className="size-3.5" aria-hidden />
            <span>{steps.length === 0 ? (emptyLabel ?? "Choose a model") : "Add fallback"}</span>
          </Button>
        ) : <span />}

        {steps.length - 1 >= LONG_CHAIN_FALLBACKS ? (
          <span data-slot="route-long" className="text-2xs text-chrome">
            Each step is tried in turn, so a long chain waits longer before a call gives up.
          </span>
        ) : !atCapacity && !canAdd ? (
          steps.length === 0 && emptyNoModelsNote ? (
            <div data-slot="fallback-hint" className="text-2xs text-chrome">{emptyNoModelsNote}</div>
          ) : (
            <span data-slot="fallback-hint" className="text-2xs text-chrome">
              No other model to fall back to. Add one in{" "}
              <NavButton to="/settings?tab=providers" className="inline underline underline-offset-2 hover:text-foreground">
                Providers
              </NavButton>
              .
            </span>
          )
        ) : null}
      </div>

      <RouteModelPicker
        open={pickingFor !== null}
        onOpenChange={(open) => {
          if (!open) setPickingFor(null);
        }}
        title={
          pickingFor?.mode === "replace"
            ? `${routeLabel} · Step #${pickingFor.index + 1}`
            : steps.length === 0
              ? (emptyLabel ?? `Choose model for ${routeLabel}`)
              : `Add fallback to ${routeLabel}`
        }
        config={config}
        used={used}
        current={pickerStep?.model}
        decisions={decisions}
        decisionsOnly={decisionsOnly}
        allowAcp={allowAcp}
        footerNote={
          decisionsOnly
            ? "Decision models only."
            : !allowAcp
              ? "Direct API & plan models only."
              : undefined
        }
        emptyNotice={emptyNoModelsNote}
        resolveFallbackFocus={() => {
          const last = lastPickRef.current;
          if (!last) return null;
          if (last.mode === "replace") {
            return chainRef.current?.querySelector<HTMLElement>(`[data-step="${last.index}"]`) ?? null;
          }
          return chainRef.current?.querySelector<HTMLElement>("[data-add-step]") ?? null;
        }}
        onPickModel={(modelRef) => {
          if (pickingFor?.mode === "replace") {
            replaceStepModel(pickingFor.index, modelRef);
          } else {
            onChange([...steps, { model: modelRef, reasoningEffort: "provider-default" }]);
          }
        }}
      />
    </div>
  );
}

function SortableStepRow({
  id,
  step,
  index,
  count,
  config,
  touchMode,
  canReorder,
  reorderable,
  removable,
  onPickModel,
  onChangeStep,
  onMove,
  onRemove
}: {
  id: string;
  step: RouteStep;
  index: number;
  count: number;
  config: SettingsConfigResponse;
  touchMode: boolean;
  canReorder: boolean;
  reorderable: boolean;
  removable: boolean;
  onPickModel: () => void;
  onChangeStep: (next: RouteStep) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
}) {
  const sortable = useSortable({ id, disabled: !canReorder });
  const style: CSSProperties = {
    transform: DndCSS.Translate.toString(sortable.transform),
    transition: motionAllowed() ? sortable.transition : undefined
  };
  return (
    <StepRowView
      sortId={id}
      frameRef={sortable.setNodeRef}
      frameStyle={style}
      dragListeners={canReorder ? (sortable.listeners as Record<string, (event: never) => void> | undefined) : undefined}
      step={step}
      index={index}
      count={count}
      config={config}
      touchMode={touchMode}
      canReorder={canReorder}
      reorderable={reorderable}
      dragging={sortable.isDragging}
      removable={removable}
      onPickModel={onPickModel}
      onChangeStep={onChangeStep}
      onMove={onMove}
      onRemove={onRemove}
    />
  );
}

function StepRowView({
  sortId,
  frameRef,
  frameStyle,
  dragListeners,
  step,
  index,
  count,
  config,
  touchMode,
  canReorder,
  reorderable,
  dragging = false,
  lifted = false,
  removable,
  onPickModel,
  onChangeStep,
  onMove,
  onRemove
}: {
  sortId?: string;
  frameRef?: (node: HTMLElement | null) => void;
  frameStyle?: CSSProperties;
  dragListeners?: Record<string, (event: never) => void>;
  step: RouteStep;
  index: number;
  count: number;
  config: SettingsConfigResponse;
  touchMode: boolean;
  canReorder: boolean;
  reorderable: boolean;
  dragging?: boolean;
  lifted?: boolean;
  removable: boolean;
  onPickModel?: () => void;
  onChangeStep?: (next: RouteStep) => void;
  onMove?: (to: number) => void;
  onRemove?: () => void;
}) {
  const { provider, providerName, modelId, providerType, acpPreset } = splitModelRef(config, step.model);
  const named = Boolean(step.model);
  const displayRef = named ? formatModelRefLabel(config, step.model) : "";
  const decision = named && isDecisionModelRef(config, step.model);
  const supportsReasoning = named && !decision && modelSupportsReasoning(config, step.model);
  const takesTier = named && stepTakesTier(config, step.model);
  const tierOptions = takesTier ? serviceTierOptionsFor(providerType, acpPreset) : [];
  const activeTierLabel = stepTierLabel(config, step);
  const activeEffortLabel = effortShortLabel(step.reasoningEffort);

  const effortControl = decision ? (
    <span className="rounded border border-border-soft px-1.5 py-0.5 text-2xs text-faint">
      Decision model
    </span>
  ) : named && !supportsReasoning ? (
    <span className="rounded border border-border-soft px-1.5 py-0.5 text-2xs text-faint">
      No reasoning
    </span>
  ) : named && !lifted ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-slot="step-effort"
          aria-label="Reasoning effort"
          className={cn(
            "hit relative inline-flex shrink-0 items-center justify-center gap-1 rounded-md border px-2 text-2xs font-medium outline-none transition-colors hover:bg-sel focus-visible:ring-[3px] focus-visible:ring-ring/30 pointer-coarse:h-8 pointer-coarse:min-w-9 pointer-coarse:px-2.5",
            touchMode ? "h-8 px-2.5" : "h-7",
            step.reasoningEffort !== "provider-default"
              ? "border-status-review/45 bg-status-review/10 text-foreground"
              : "border-border-soft bg-panel text-muted-foreground"
          )}
        >
          <span className="text-faint">Effort:</span>
          <span>{activeEffortLabel}</span>
          <ChevronDown className="size-3 text-faint" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-36">
        <DropdownMenuLabel className="label-micro text-faint">
          Reasoning effort
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={step.reasoningEffort}
          onValueChange={(value) => {
            if (value) onChangeStep?.({ ...step, reasoningEffort: value as ReasoningEffort });
          }}
        >
          {REASONING_EFFORT_OPTIONS.map((opt) => (
            <DropdownMenuRadioItem key={opt.value} value={opt.value} className="text-xs">
              {opt.value === "provider-default" ? "Default" : opt.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const tierControl = takesTier && !lifted ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-slot="step-tier"
          aria-label="Service tier"
          className={cn(
            "hit relative inline-flex shrink-0 items-center justify-center gap-1 rounded-md border px-2 text-2xs font-medium outline-none transition-colors hover:bg-sel focus-visible:ring-[3px] focus-visible:ring-ring/30 pointer-coarse:h-8 pointer-coarse:min-w-9 pointer-coarse:px-2.5",
            touchMode ? "h-8 px-2.5" : "h-7",
            activeTierLabel
              ? "border-status-review/45 bg-status-review/10 text-foreground"
              : "border-border-soft bg-panel text-muted-foreground"
          )}
        >
          <span className="text-faint">Tier:</span>
          <span>{activeTierLabel || "Default"}</span>
          <ChevronDown className="size-3 text-faint" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-36">
        <DropdownMenuLabel className="label-micro text-faint">
          Service tier
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={step.serviceTier || NO_TIER}
          onValueChange={(value) => {
            if (value) {
              onChangeStep?.(value === NO_TIER ? withoutTier(step) : { ...step, serviceTier: value as ServiceTier });
            }
          }}
        >
          {tierOptions.map((opt) => (
            <DropdownMenuRadioItem key={opt.value || NO_TIER} value={opt.value || NO_TIER} className="text-xs">
              {opt.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  if (touchMode) {
    const hasMetaRow = Boolean(effortControl || tierControl);
    const hasMenuActions = reorderable || removable;
    return (
      <div
        ref={frameRef}
        style={frameStyle}
        data-slot={lifted ? "step-card-overlay" : "step-card"}
        data-sort-id={!lifted ? sortId : undefined}
        data-dragging={dragging ? "" : undefined}
        onContextMenu={!lifted && canReorder ? (event) => event.preventDefault() : undefined}
        className={cn(
          "flex min-w-0 flex-col gap-1.5 px-3.5 py-2.5 transition-[opacity,box-shadow]",
          index === 0 && "border-l-2 border-l-status-review/60",
          canReorder && "select-none [-webkit-touch-callout:none]",
          dragging && "opacity-40",
          lifted && "pointer-events-none scale-[1.01] rounded-lg border border-status-review/45 bg-panel shadow-lg ring-2 ring-status-review/40"
        )}
        {...(!lifted && canReorder ? dragListeners : undefined)}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            data-slot="step-index"
            title={index === 0 ? "Primary model" : `Fallback #${index}`}
            className={cn(
              "inline-flex size-5.5 shrink-0 items-center justify-center rounded-md text-2xs font-semibold tabular-nums",
              index === 0 ? "bg-status-review/15 text-status-review" : "bg-sel text-muted-foreground"
            )}
          >
            #{index + 1}
          </span>

          <button
            type="button"
            data-step={index}
            title={displayRef || undefined}
            aria-label={`${index === 0 ? "First choice" : `Fallback ${index}`}: ${displayRef || "no model"}`}
            onClick={onPickModel}
            className="inline-flex min-h-9 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-border-soft bg-panel px-2.5 py-1.5 text-left outline-none transition-colors hover:border-border hover:bg-sel focus-visible:ring-[3px] focus-visible:ring-ring/30"
          >
            {named ? <ProviderMark letter={markLetter(providerName || modelId)} size="sm" /> : null}
            {named ? (
              <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                {modelId || step.model}
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate text-xs text-chrome">Choose a model</span>
            )}
            {named && provider ? (
              <span
                data-slot="step-provider"
                className="max-w-24 shrink-0 truncate rounded bg-sel px-1.5 py-0.5 text-2xs text-muted-foreground"
              >
                {providerName}
              </span>
            ) : null}
            <ChevronDown className="size-3.5 shrink-0 text-faint" aria-hidden />
          </button>

          {!lifted && hasMenuActions ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-slot="step-actions"
                  aria-label={`Step ${index + 1} actions`}
                  title="Step actions"
                  className="hit relative flex size-8 shrink-0 items-center justify-center rounded-md text-chrome outline-none transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30"
                >
                  <MoreHorizontal className="size-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-40">
                {reorderable ? (
                  <>
                    <DropdownMenuItem disabled={index === 0} onSelect={() => onMove?.(index - 1)}>
                      <ArrowUp className="h-4 w-4" />
                      Move up
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={index === count - 1} onSelect={() => onMove?.(index + 1)}>
                      <ArrowDown className="h-4 w-4" />
                      Move down
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                ) : null}
                <DropdownMenuItem
                  variant="destructive"
                  disabled={!removable}
                  onSelect={() => {
                    if (removable) onRemove?.();
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                  Remove step
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>

        {hasMetaRow ? (
          <div className="flex flex-wrap items-center gap-1.5 pl-7.5">
            {effortControl}
            {tierControl}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      ref={frameRef}
      style={frameStyle}
      data-slot={lifted ? "step-card-overlay" : "step-card"}
      data-sort-id={!lifted ? sortId : undefined}
      data-dragging={dragging ? "" : undefined}
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-2 rounded-lg border bg-background px-2.5 py-2 transition-[border-color,box-shadow]",
        index === 0 ? "border-status-review/35" : "border-border-soft",
        dragging && "opacity-40",
        lifted && "pointer-events-none shadow-lg ring-2 ring-status-review/40"
      )}
      {...(!lifted && canReorder ? dragListeners : undefined)}
    >
      {canReorder ? (
        <span
          data-drag-handle
          aria-hidden
          title="Drag to reorder"
          className="flex shrink-0 cursor-grab select-none items-center justify-center text-faint/70 hover:text-muted-foreground active:cursor-grabbing pointer-coarse:hidden"
        >
          <GripVertical className="size-3.5" />
        </span>
      ) : null}

      <span
        data-slot="step-index"
        title={index === 0 ? "Primary model" : `Fallback #${index}`}
        className={cn(
          "inline-flex size-5.5 shrink-0 items-center justify-center rounded-md text-2xs font-semibold tabular-nums",
          index === 0 ? "bg-status-review/15 text-status-review" : "bg-sel text-muted-foreground"
        )}
      >
        #{index + 1}
      </span>

      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-step={index}
          title={displayRef || undefined}
          aria-label={`${index === 0 ? "First choice" : `Fallback ${index}`}: ${displayRef || "no model"}`}
          onClick={onPickModel}
          className="inline-flex min-h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border-soft bg-panel px-2 py-1 text-left outline-none transition-colors hover:border-border hover:bg-sel focus-visible:ring-[3px] focus-visible:ring-ring/30"
        >
          {named ? <ProviderMark letter={markLetter(providerName || modelId)} size="sm" /> : null}
          {named ? (
            <span className="min-w-0 truncate font-mono text-xs font-medium text-foreground">
              {modelId || step.model}
            </span>
          ) : (
            <span className="min-w-0 truncate text-xs text-chrome">Choose a model</span>
          )}
          {named && provider ? (
            <span
              data-slot="step-provider"
              className="max-w-32 shrink-0 truncate rounded bg-sel px-1.5 py-0.5 text-2xs text-muted-foreground"
            >
              {providerName}
            </span>
          ) : null}
          <ChevronDown className="size-3 shrink-0 text-faint" aria-hidden />
        </button>

        {effortControl}
        {tierControl}
      </div>

      {!lifted ? (
        <div data-slot="step-ops" className="ml-auto flex shrink-0 items-center gap-0.5">
          {reorderable ? (
            <>
              <button
                type="button"
                aria-label="Move step up"
                title="Move up"
                disabled={index === 0}
                onClick={() => onMove?.(index - 1)}
                className="flex size-7 items-center justify-center rounded-md text-chrome outline-none transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:opacity-35"
              >
                <ArrowUp className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label="Move step down"
                title="Move down"
                disabled={index === count - 1}
                onClick={() => onMove?.(index + 1)}
                className="flex size-7 items-center justify-center rounded-md text-chrome outline-none transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:opacity-35"
              >
                <ArrowDown className="size-3.5" />
              </button>
            </>
          ) : null}
          <button
            type="button"
            aria-label={`Remove ${displayRef || "this step"}`}
            title="Remove step"
            disabled={!removable}
            onClick={onRemove}
            className="flex size-7 items-center justify-center rounded-md text-chrome outline-none transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:opacity-30"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Compact inline summary of a route's resolved steps. */
export function RouteSummary({ steps, config }: { steps: RouteStep[]; config: SettingsConfigResponse }) {
  const named = steps.filter((step) => step.model);
  if (named.length === 0) return <span className="text-xs text-muted-foreground">No model yet</span>;
  const shared = sharedRouteShortNames(config, named);
  return (
    <>
      {named.map((step, index) => {
        const { provider, providerName, modelId } = splitModelRef(config, step.model);
        const label = modelId || step.model;
        const displayRef = formatModelRefLabel(config, step.model);
        const showProvider = Boolean(provider && shared.has(shortName(label)));
        const effort = stepEffortShown(config, step) ? effortShortLabel(step.reasoningEffort) : "";
        const tier = stepTierLabel(config, step);
        return (
          <Fragment key={index}>
            {index > 0 ? <ArrowRight className="size-3 text-faint" aria-hidden /> : null}
            <span data-slot="summary-step" title={displayRef} className="inline-flex min-w-0 items-center gap-1">
              <span
                className={cn(
                  "inline-grid min-w-0 max-w-full items-center rounded-sm bg-sel px-1.5 py-0.5 font-mono text-2xs text-foreground",
                  showProvider ? "grid-cols-[minmax(0,1fr)_minmax(0,max-content)]" : "grid-cols-[minmax(0,1fr)]"
                )}
              >
                <span className="min-w-0 truncate">{label}</span>
                {showProvider ? (
                  <span className="max-w-48 truncate whitespace-pre font-sans text-muted-foreground">
                    {" · "}
                    {providerName}
                  </span>
                ) : null}
              </span>
              {effort ? (
                <span data-slot="summary-effort" className="text-2xs text-muted-foreground">
                  {effort}
                </span>
              ) : null}
              {tier ? (
                <span data-slot="summary-tier" className="text-2xs text-muted-foreground">
                  {effort ? `· ${tier}` : tier}
                </span>
              ) : null}
            </span>
          </Fragment>
        );
      })}
    </>
  );
}

function shortName(ref: string): string {
  return ref.slice(ref.lastIndexOf("/") + 1) || ref;
}

function sharedRouteShortNames(config: SettingsConfigResponse, steps: readonly RouteStep[] = []): ReadonlySet<string> {
  const providersByShort = new Map<string, Set<string>>();
  const add = (provider: string, modelId: string) => {
    if (!provider || !modelId) return;
    const short = shortName(modelId);
    if (!short) return;
    let providers = providersByShort.get(short);
    if (!providers) {
      providers = new Set<string>();
      providersByShort.set(short, providers);
    }
    providers.add(provider);
  };
  const addRef = (ref: string | undefined) => {
    if (!ref) return;
    const { provider, modelId } = splitModelRef(config, ref);
    add(provider, modelId);
  };
  for (const [provider, settings] of Object.entries(config.models.providers)) {
    for (const model of settings.models) add(provider, model.id);
  }
  addRef(config.models.default?.model);
  for (const fallback of config.models.default?.modelFallbacks ?? []) addRef(fallback.model);
  for (const step of steps) addRef(step.model);
  const shared = new Set<string>();
  for (const [short, providers] of providersByShort) {
    if (providers.size > 1) shared.add(short);
  }
  return shared;
}

const NO_TIER = "default";

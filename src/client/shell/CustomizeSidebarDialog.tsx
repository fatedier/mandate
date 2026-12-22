import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from "react";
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
  type DragStartEvent,
  type Modifier
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS as DndCSS } from "@dnd-kit/utilities";
import { GripVertical, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import {
  isDefaultSidebarNav,
  SIDEBAR_NAV_META,
  type SidebarNavId
} from "@/shell/sidebar-nav-config";
import { useUIStore } from "@/store/ui";
import { motionAllowed } from "@/lib/motion";
import { cn } from "@/lib/utils";

const DROP_ANIMATION = { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" };

const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0
});

/** Keyboard reordering uses ArrowUp/ArrowDown directly on each row's grip
 *  button, so suppress dnd-kit's Space/Enter drag-mode announcements. */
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

function pointerYOf(event: Event): number | null {
  const touch = (event as TouchEvent).touches?.[0] ?? (event as TouchEvent).changedTouches?.[0];
  if (touch && Number.isFinite(touch.clientY)) return touch.clientY;
  if ("clientY" in event) {
    const { clientY } = event as MouseEvent;
    if (Number.isFinite(clientY)) return clientY;
  }
  return null;
}

interface RowSlot {
  id: SidebarNavId;
  top: number;
  bottom: number;
}

function snapshotRowSlots(container: HTMLElement | null): RowSlot[] {
  if (!container) return [];
  const slots: RowSlot[] = [];
  for (const el of container.querySelectorAll<HTMLElement>('[data-slot="customize-sidebar-row"][data-nav-id]')) {
    const id = el.dataset.navId as SidebarNavId | undefined;
    if (!id) continue;
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) continue;
    slots.push({ id, top: rect.top, bottom: rect.bottom });
  }
  return slots;
}

function rowIdAtPointerY(y: number, slots: readonly RowSlot[]): SidebarNavId | null {
  let bestId: SidebarNavId | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const slot of slots) {
    if (y >= slot.top && y <= slot.bottom) return slot.id;
    const center = (slot.top + slot.bottom) / 2;
    const dist = Math.abs(y - center);
    if (dist < bestDist) {
      bestDist = dist;
      bestId = slot.id;
    }
  }
  return bestId;
}

/** Per-device sidebar destination manager: drag to reorder, toggle which items
 *  stay pinned in the sidebar versus under More, or reset to defaults. */
export function CustomizeSidebarDialog({ open, onOpenChange, returnFocusTo }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Durable focus target restored when the dialog closes (e.g. mobile menu button). */
  returnFocusTo?: RefObject<HTMLElement | null> | (() => HTMLElement | null);
}) {
  const order = useUIStore((s) => s.sidebarNavOrder);
  const pinned = useUIStore((s) => s.sidebarNavPinned);
  const togglePinned = useUIStore((s) => s.toggleSidebarNavPinned);
  const moveItem = useUIStore((s) => s.moveSidebarNavItem);
  const reorderItem = useUIStore((s) => s.reorderSidebarNavItem);
  const reset = useUIStore((s) => s.resetSidebarNav);
  const [activeId, setActiveId] = useState<SidebarNavId | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pointerYRef = useRef<number | null>(null);
  const dragSlotsRef = useRef<RowSlot[]>([]);

  useEffect(() => {
    if (!open) {
      pointerYRef.current = null;
      dragSlotsRef.current = [];
      return;
    }
    const kinds = ["mousedown", "mousemove", "mouseup", "touchstart", "touchmove", "touchend"] as const;
    const track = (event: Event) => {
      const y = pointerYOf(event);
      if (y !== null) pointerYRef.current = y;
    };
    for (const kind of kinds) window.addEventListener(kind, track, true);
    return () => {
      for (const kind of kinds) window.removeEventListener(kind, track, true);
    };
  }, [open]);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 200, tolerance: 6 },
      bypassActivationConstraint: ({ event }) => isDragHandleTarget(event.target)
    })
  );

  const pinnedSet = new Set<SidebarNavId>(pinned);
  const atDefaults = isDefaultSidebarNav(order, pinned);

  const collisionDetection: CollisionDetection = (args) => {
    const liveSlots: RowSlot[] = [];
    for (const container of args.droppableContainers) {
      if (container.disabled) continue;
      const rect = args.droppableRects.get(container.id);
      if (!rect || rect.height <= 0) continue;
      liveSlots.push({
        id: container.id as SidebarNavId,
        top: rect.top,
        bottom: rect.bottom
      });
    }
    if (liveSlots.length > 0) dragSlotsRef.current = liveSlots;
    const y = pointerYRef.current;
    if (y !== null && liveSlots.length > 0) {
      const hitId = rowIdAtPointerY(y, liveSlots);
      if (hitId !== null) {
        const container = args.droppableContainers.find((c) => c.id === hitId);
        if (container) {
          return [{ id: container.id, data: { droppableContainer: container, value: 0 } }];
        }
      }
    }
    return closestCenter(args);
  };

  const handleDragStart = (event: DragStartEvent) => {
    const id = event.active.id as SidebarNavId;
    if (!order.includes(id)) return;
    dragSlotsRef.current = snapshotRowSlots(listRef.current);
    setActiveId(id);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const slots = dragSlotsRef.current;
    dragSlotsRef.current = [];
    setActiveId(null);
    const active = event.active.id as SidebarNavId;
    // Resolve against the latest captured pointer Y and untransformed row
    // slots first so fast single-move drags (where MouseSensor consumes the
    // sole mousemove to activate dragging) still land on the pointed slot.
    const y = pointerYRef.current;
    const target =
      (y !== null && slots.length > 0 ? rowIdAtPointerY(y, slots) : null) ??
      ((event.over?.id as SidebarNavId | undefined) ?? null);
    if (!target || target === active) return;
    reorderItem(active, target);
  };

  const handleDragCancel = () => {
    dragSlotsRef.current = [];
    setActiveId(null);
  };

  const handleDialogOpenChange = (next: boolean) => {
    if (!next) setActiveId(null);
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        data-slot="customize-sidebar-dialog"
        className="sm:max-w-md"
        onEscapeKeyDown={(event) => {
          if (activeId !== null) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          const target = typeof returnFocusTo === "function" ? returnFocusTo() : returnFocusTo?.current;
          if (target && target.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Customize sidebar</DialogTitle>
          <DialogDescription>
            Drag to reorder or choose which destinations stay pinned in the sidebar on this device. Unpinned items remain available under More.
          </DialogDescription>
        </DialogHeader>

        <DndContext
          accessibility={QUIET_DND}
          sensors={sensors}
          collisionDetection={collisionDetection}
          modifiers={[restrictToVerticalAxis]}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <SortableContext items={order} strategy={verticalListSortingStrategy}>
            <div ref={listRef} className="flex min-w-0 flex-col divide-y divide-border-soft overflow-hidden rounded-md border border-border-soft bg-sidebar/50">
              {order.map((id, index) => (
                <SortableSidebarRow
                  key={id}
                  id={id}
                  isPinned={pinnedSet.has(id)}
                  isFirst={index === 0}
                  isLast={index === order.length - 1}
                  onMove={(direction) => moveItem(id, direction)}
                  onTogglePinned={() => togglePinned(id)}
                />
              ))}
            </div>
          </SortableContext>
          {typeof document !== "undefined" && createPortal(
            <DragOverlay
              zIndex={60}
              dropAnimation={motionAllowed() ? DROP_ANIMATION : null}
              modifiers={[restrictToVerticalAxis]}
            >
              {activeId ? (
                <SidebarRowPreview id={activeId} isPinned={pinnedSet.has(activeId)} />
              ) : null}
            </DragOverlay>,
            document.body
          )}
        </DndContext>

        <DialogFooter className="flex-row flex-wrap items-center justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={atDefaults}
            onClick={reset}
            className="gap-1.5 text-muted-foreground hover:text-foreground"
          >
            <RotateCcw className="size-3.5" />
            Reset to defaults
          </Button>
          <Button type="button" size="sm" onClick={() => handleDialogOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SortableSidebarRow({ id, isPinned, isFirst, isLast, onMove, onTogglePinned }: {
  id: SidebarNavId;
  isPinned: boolean;
  isFirst: boolean;
  isLast: boolean;
  onMove: (direction: "up" | "down") => void;
  onTogglePinned: () => void;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id });
  const handleRef = useRef<HTMLButtonElement>(null);
  const meta = SIDEBAR_NAV_META[id];
  const Icon = meta.icon;
  const style: CSSProperties = {
    transform: DndCSS.Transform.toString(transform),
    transition: motionAllowed() ? transition : undefined
  };

  const onHandleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowUp" && !isFirst) {
      event.preventDefault();
      onMove("up");
      requestAnimationFrame(() => handleRef.current?.focus({ preventScroll: true }));
    } else if (event.key === "ArrowDown" && !isLast) {
      event.preventDefault();
      onMove("down");
      requestAnimationFrame(() => handleRef.current?.focus({ preventScroll: true }));
    }
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-slot="customize-sidebar-row"
      data-nav-id={id}
      data-dragging={isDragging ? "true" : undefined}
      className={cn(
        "flex min-w-0 items-center gap-2 px-2 py-2 sm:gap-2.5 sm:px-2.5 pointer-coarse:py-1.5",
        isDragging && "opacity-35"
      )}
    >
      <div
        {...listeners}
        className="flex min-w-0 flex-1 cursor-grab items-center gap-2 select-none active:cursor-grabbing sm:gap-2.5"
      >
        <button
          ref={handleRef}
          type="button"
          data-drag-handle
          data-slot="customize-sidebar-drag-handle"
          aria-label={`Reorder ${meta.label}`}
          title="Drag to reorder · Arrow keys to move"
          onKeyDown={onHandleKeyDown}
          className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-faint transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 active:cursor-grabbing pointer-coarse:size-9"
        >
          <GripVertical aria-hidden className="size-3.5" />
        </button>
        <Icon className={cn("size-4 shrink-0", isPinned ? "text-foreground" : "text-muted-foreground")} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground">{meta.label}</div>
          {meta.description && (
            <div className="truncate text-2xs text-faint">{meta.description}</div>
          )}
        </div>
      </div>
      <Switch
        checked={isPinned}
        onCheckedChange={onTogglePinned}
        aria-label={`Show ${meta.label} in sidebar`}
      />
    </div>
  );
}

function SidebarRowPreview({ id, isPinned }: { id: SidebarNavId; isPinned: boolean }) {
  const meta = SIDEBAR_NAV_META[id];
  const Icon = meta.icon;
  return (
    <div
      data-slot="customize-sidebar-row-overlay"
      className="flex min-w-0 cursor-grabbing items-center gap-2 rounded-md border border-border bg-panel px-2 py-2 shadow-popover select-none sm:gap-2.5 sm:px-2.5 pointer-coarse:py-1.5"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
        <span className="flex size-6 shrink-0 items-center justify-center text-foreground pointer-coarse:size-9">
          <GripVertical aria-hidden className="size-3.5" />
        </span>
        <Icon className={cn("size-4 shrink-0", isPinned ? "text-foreground" : "text-muted-foreground")} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground">{meta.label}</div>
          {meta.description && (
            <div className="truncate text-2xs text-faint">{meta.description}</div>
          )}
        </div>
      </div>
      <Switch
        checked={isPinned}
        disabled
        aria-hidden
        tabIndex={-1}
        className="pointer-events-none opacity-80"
      />
    </div>
  );
}

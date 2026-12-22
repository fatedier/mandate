import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { Infinity as InfinityIcon, MoreHorizontal, PanelRight, Pencil, PinOff, Tag, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { cn } from "@/lib/utils";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { CompactNowItem } from "@/routes/window/chat/CompactNowItem";
import { MentionDropdownMenuContent, MentionMenuItem } from "@/routes/window/chat/composer-mention";
import { BackgroundTasksMenuItem, BackgroundTasksPanel } from "@/routes/window/chat/BackgroundTasksList";
import { openThreadBeside } from "@/routes/thread-tabs/open-thread-beside";
import { useIsMobile } from "@/hooks/useIsMobile";
import { ArchiveThreadDialog } from "./ArchiveThreadDialog";
import { ThreadLabelsSheet } from "./ThreadLabels";
import { BookmarkDropdownMenuItem } from "@/routes/bookmarks/BookmarkControls";
import { setInSidebar } from "@/routes/duty/duty-actions";

const ROW_MENU_BUTTON_CLASS = cn(
  "absolute top-1/2 right-0.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-faint transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
  "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 data-[state=open]:opacity-100",
  "pointer-coarse:hidden"
);

export interface RowMenuOpenRequest {
  /** Monotonic token so repeated right-clicks / long-presses re-open at the new point. */
  id: number;
  point: { x: number; y: number };
}

/**
 * An open thread's ⋯ menu: in its page's header, and on its row in the
 * sidebar (`row`, named by the thread's title, with Mention instead of
 * Compact now, and no list of its background tasks: that opens under the
 * page's button). Open beside opens the thread as a tab of the personal
 * agent's panel and goes there; `onLeave` runs first (the phone's drawer
 * closes). On a phone the page's menu also opens the thread's labels: its
 * header has no room for them.
 */
export function ThreadMenu({ threadId, row, onLeave, openRequest }: {
  threadId: string;
  row?: { title: string };
  onLeave?: () => void;
  openRequest?: RowMenuOpenRequest | null;
}) {
  if (row) return <LazyRowThreadMenu threadId={threadId} row={row} onLeave={onLeave} openRequest={openRequest} />;
  return <PageThreadMenu threadId={threadId} onLeave={onLeave} />;
}

/** Defers Radix DropdownMenu, router, and store subscriptions on sidebar/drawer
 *  rows until the row's ⋯ button is pressed, the row is right-clicked, or the
 *  row is long-pressed on touch screens. */
function LazyRowThreadMenu({ threadId, row, onLeave, openRequest }: {
  threadId: string;
  row: { title: string };
  onLeave?: () => void;
  openRequest?: RowMenuOpenRequest | null;
}) {
  const [activation, setActivation] = useState<{ mode: "pointer" | "keyboard"; wasFocused: boolean } | null>(null);
  const lazyFocusedRef = useRef(false);
  if (activation || openRequest) {
    return (
      <RowThreadMenu
        threadId={threadId}
        row={row}
        onLeave={onLeave}
        initialOpenMode={activation?.mode ?? "pointer"}
        restoreTriggerFocusOnMount={activation?.wasFocused ?? false}
        lazyFocusedRef={lazyFocusedRef}
        openRequest={openRequest ?? null}
      />
    );
  }
  return (
    <button
      type="button"
      data-slot="nav-row-menu"
      aria-label={`Actions for ${row.title}`}
      aria-haspopup="menu"
      aria-expanded={false}
      data-state="closed"
      className={ROW_MENU_BUTTON_CLASS}
      onFocus={() => { lazyFocusedRef.current = true; }}
      onBlur={() => { lazyFocusedRef.current = false; }}
      onPointerDown={(event) => {
        if (event.button === 0 && !event.ctrlKey) {
          event.preventDefault();
          setActivation({ mode: "pointer", wasFocused: document.activeElement === event.currentTarget });
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
          event.preventDefault();
          setActivation({ mode: "keyboard", wasFocused: document.activeElement === event.currentTarget });
        }
      }}
      onClick={(event) => {
        setActivation((current) => current ?? { mode: "pointer", wasFocused: document.activeElement === event.currentTarget });
      }}
    >
      <MoreHorizontal className="size-3.5" />
    </button>
  );
}

const BUTTON_ANCHOR_CLASS = "pointer-events-none absolute top-1/2 right-0.5 size-6 -translate-y-1/2";

function RowThreadMenu({ threadId, row, onLeave, initialOpenMode, restoreTriggerFocusOnMount, lazyFocusedRef, openRequest }: {
  threadId: string;
  row: { title: string };
  onLeave?: () => void;
  initialOpenMode: "pointer" | "keyboard";
  restoreTriggerFocusOnMount: boolean;
  lazyFocusedRef: RefObject<boolean>;
  openRequest: RowMenuOpenRequest | null;
}) {
  const navigate = useNavigate();
  const agent = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const inDutySidebar = useManagerThreadsStore((s) => Boolean(s.threads.get(threadId)?.duty?.sidebarAddedAt));
  const longLived = useManagerThreadsStore((s) => Boolean(s.threads.get(threadId)?.longLived));
  const toggleLongLived = async () => {
    const result = await useManagerThreadsStore.getState().setLongLived(threadId, !longLived);
    if ("error" in result) toast.error(result.error);
  };
  const menuButtonId = useId();
  const [open, setOpen] = useState(true);
  const [anchorPoint, setAnchorPoint] = useState<{ x: number; y: number } | null>(() => openRequest?.point ?? null);
  const lastRequestId = useRef<number | null>(openRequest?.id ?? null);
  const [renaming, setRenaming] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const escapeFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialKeyboardOpen = useRef(initialOpenMode === "keyboard");
  useLayoutEffect(() => {
    return () => {
      if (escapeFocusTimerRef.current) clearTimeout(escapeFocusTimerRef.current);
    };
  }, []);
  // Handle subsequent right-click or touch long-press requests after the lazy
  // menu has already mounted.
  useLayoutEffect(() => {
    if (!openRequest || openRequest.id === lastRequestId.current) return;
    lastRequestId.current = openRequest.id;
    initialKeyboardOpen.current = false;
    setAnchorPoint(openRequest.point);
    setOpen(true);
  }, [openRequest]);
  // When the lazy button unmounted while focused, transfer focus to the live
  // trigger before the menu's FocusScope mounts so parent FocusScopes (such as
  // the mobile drawer) keep a connected fallback target after nested dialogs close.
  useLayoutEffect(() => {
    if (restoreTriggerFocusOnMount || lazyFocusedRef.current) {
      lazyFocusedRef.current = false;
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [restoreTriggerFocusOnMount, lazyFocusedRef]);
  const openBeside = () => {
    void openThreadBeside(threadId).then((shown) => {
      if (!shown) return;
      onLeave?.();
      void navigate("/agent");
    });
  };
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) initialKeyboardOpen.current = false;
  };
  const openFromButton = (mode: "pointer" | "keyboard") => {
    initialKeyboardOpen.current = mode === "keyboard";
    setAnchorPoint(null);
    setOpen(true);
  };
  const focusRowTrigger = () => {
    const button = triggerRef.current;
    if (!button) return;
    if (getComputedStyle(button).display !== "none") {
      button.focus({ preventScroll: true });
      return;
    }
    const rowLink = button.previousElementSibling;
    if (rowLink instanceof HTMLElement) rowLink.focus({ preventScroll: true });
  };
  return (
    <>
    {/* Keep the visible ⋯ button permanently mounted outside DropdownMenuTrigger
        so switching between ⋯ and right-click/long-press never unmounts the
        focused button or breaks a parent drawer's FocusScope. */}
    <button
      ref={triggerRef}
      id={menuButtonId}
      type="button"
      data-slot="nav-row-menu"
      aria-label={`Actions for ${row.title}`}
      aria-haspopup="menu"
      aria-expanded={open}
      data-state={open ? "open" : "closed"}
      className={ROW_MENU_BUTTON_CLASS}
      onPointerDown={(event) => {
        if (event.button === 0 && !event.ctrlKey) {
          event.preventDefault();
          if (open) {
            handleOpenChange(false);
          } else {
            openFromButton("pointer");
          }
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
          event.preventDefault();
          openFromButton("keyboard");
        }
      }}
      onClick={() => {
        if (!open) openFromButton("pointer");
      }}
    >
      <MoreHorizontal className="size-3.5" />
    </button>
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      {anchorPoint ? (
        createPortal(
          /* Portal the fixed pointer anchor to document.body so a CSS transform
             on the row (e.g. during useSlideOnReorder) never turns the row into
             its containing block and shifts viewport client coordinates. */
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              data-slot="nav-row-menu-anchor"
              data-anchor-mode="pointer"
              className="pointer-events-none fixed z-50 size-0"
              style={{ left: anchorPoint.x, top: anchorPoint.y }}
            />
          </DropdownMenuTrigger>,
          document.body
        )
      ) : (
        <DropdownMenuTrigger asChild>
          {/* In button mode, sit absolutely over the row's ⋯ slot so Floating UI
              tracks live row reorders. */}
          <span
            aria-hidden
            data-slot="nav-row-menu-anchor"
            data-anchor-mode="button"
            className={BUTTON_ANCHOR_CLASS}
          />
        </DropdownMenuTrigger>
      )}
      <MentionDropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={anchorPoint ? 8 : 4}
        collisionPadding={12}
        aria-labelledby={menuButtonId}
        onEscapeKeyDown={() => {
          // Since DropdownMenuTrigger sits on the non-focusable anchor span,
          // return focus explicitly to the row's ⋯ button (or the row link on
          // touch devices where ⋯ is hidden) on Escape.
          if (escapeFocusTimerRef.current) clearTimeout(escapeFocusTimerRef.current);
          escapeFocusTimerRef.current = setTimeout(() => {
            escapeFocusTimerRef.current = null;
            focusRowTrigger();
          }, 0);
        }}
        onCloseAutoFocus={(event) => {
          if (!event.defaultPrevented) {
            event.preventDefault();
            focusRowTrigger();
          }
        }}
        onFocus={(event) => {
          // Radix Menu only focuses the first item when its own document
          // keydown listener saw the activating key. Since the keydown ran on
          // our button outside DropdownMenuTrigger, move initial container focus
          // to the first enabled item explicitly.
          if (!initialKeyboardOpen.current || event.target !== event.currentTarget) return;
          initialKeyboardOpen.current = false;
          event.currentTarget.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')?.focus({ preventScroll: true });
        }}
      >
        <BookmarkDropdownMenuItem body={{ kind: "thread", targetId: threadId }} />
        <DropdownMenuItem onSelect={openBeside}>
          <PanelRight className="h-4 w-4" />
          Open beside {agent}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setRenaming(true)}>
          <Pencil className="h-4 w-4" />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => { void toggleLongLived(); }}>
          <InfinityIcon className="h-4 w-4" />
          {longLived ? "Remove long-lived" : "Mark as long-lived"}
        </DropdownMenuItem>
        <MentionMenuItem kind="thread" id={threadId} />
        {inDutySidebar && (
          <DropdownMenuItem onSelect={() => { void setInSidebar(threadId, false); }}>
            <PinOff className="h-4 w-4" />
            Remove from sidebar
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => setArchiving(true)}>
          <Trash2 className="h-4 w-4" />
          Archive thread
        </DropdownMenuItem>
      </MentionDropdownMenuContent>
    </DropdownMenu>
    {renaming && <RenameDialog threadId={threadId} onDone={() => setRenaming(false)} />}
    {archiving && <ArchiveThreadDialog threadIds={[threadId]} onDone={() => setArchiving(false)} />}
    </>
  );
}

function PageThreadMenu({ threadId, onLeave }: { threadId: string; onLeave?: () => void }) {
  const navigate = useNavigate();
  const agent = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const longLived = useManagerThreadsStore((s) => Boolean(s.threads.get(threadId)?.longLived));
  const toggleLongLived = async () => {
    const result = await useManagerThreadsStore.getState().setLongLived(threadId, !longLived);
    if ("error" in result) toast.error(result.error);
  };
  const [renaming, setRenaming] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [labelling, setLabelling] = useState(false);
  const phonePage = useIsMobile();
  // The list of its background tasks opens under this button.
  const [menuButton, setMenuButton] = useState<HTMLButtonElement | null>(null);
  const scope = useMemo(() => ({ type: "manager" as const, threadId }), [threadId]);
  const openBeside = () => {
    void openThreadBeside(threadId).then((shown) => {
      if (!shown) return;
      onLeave?.();
      void navigate("/agent");
    });
  };
  return (
    <>
    {/* Its menu opening closes its list: one of the two at a time. */}
    <DropdownMenu onOpenChange={(menuOpen) => { if (menuOpen) setTasksOpen(false); }}>
      <DropdownMenuTrigger asChild>
        <Button ref={setMenuButton} variant="ghost" size="icon-xs" aria-label="Thread actions" className="text-chrome">
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <MentionDropdownMenuContent align="end">
        <BackgroundTasksMenuItem threadId={threadId} onOpen={() => setTasksOpen(true)} />
        <BookmarkDropdownMenuItem body={{ kind: "thread", targetId: threadId }} />
        <DropdownMenuItem onSelect={openBeside}>
          <PanelRight className="h-4 w-4" />
          Open beside {agent}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setRenaming(true)}>
          <Pencil className="h-4 w-4" />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => { void toggleLongLived(); }}>
          <InfinityIcon className="h-4 w-4" />
          {longLived ? "Remove long-lived" : "Mark as long-lived"}
        </DropdownMenuItem>
        {phonePage && (
          <DropdownMenuItem onSelect={() => setLabelling(true)}>
            <Tag className="h-4 w-4" />
            Labels…
          </DropdownMenuItem>
        )}
        <CompactNowItem scope={scope} />
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => setArchiving(true)}>
          <Trash2 className="h-4 w-4" />
          Archive thread
        </DropdownMenuItem>
      </MentionDropdownMenuContent>
    </DropdownMenu>
    <BackgroundTasksPanel threadId={threadId} open={tasksOpen} onOpenChange={setTasksOpen} anchor={menuButton} side="bottom" align="end" />
    {phonePage && <PhoneLabelsSheet threadId={threadId} open={labelling} onOpenChange={setLabelling} returnFocus={menuButton} />}
    {renaming && <RenameDialog threadId={threadId} onDone={() => setRenaming(false)} />}
    {archiving && <ArchiveThreadDialog threadIds={[threadId]} onDone={() => setArchiving(false)} />}
    </>
  );
}

const NO_LABELS: never[] = [];

/** The thread's labels in a sheet, read as the store holds them. */
function PhoneLabelsSheet({ threadId, open, onOpenChange, returnFocus }: {
  threadId: string; open: boolean; onOpenChange(open: boolean): void; returnFocus: HTMLElement | null;
}) {
  const labels = useManagerThreadsStore((s) => s.threads.get(threadId)?.labels ?? NO_LABELS);
  return <ThreadLabelsSheet threadId={threadId} labels={labels} open={open} onOpenChange={onOpenChange} returnFocus={returnFocus} />;
}

/** Rename from the menu: the phone has no title to click. */
function RenameDialog({ threadId, onDone }: { threadId: string; onDone: () => void }) {
  const title = useManagerThreadsStore((s) => s.threads.get(threadId)?.title ?? "");
  const rename = useManagerThreadsStore((s) => s.rename);
  const [draft, setDraft] = useState(title);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const next = draft.trim();
    if (!next || next === title) { onDone(); return; }
    setBusy(true);
    const r = await rename(threadId, next);
    setBusy(false);
    if ("error" in r) toast.error(r.error);
    else onDone();
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onDone(); }}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader><DialogTitle className="text-base">Rename thread</DialogTitle></DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <input
            id="thread-rename"
            aria-label="Thread title"
            autoFocus
            maxLength={80}
            value={draft}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            className="w-full rounded-md border border-border-soft bg-background px-3 py-2 text-sm outline-none focus:border-ring"
          />
          <DialogFooter className="mt-4">
            <Button type="button" variant="ghost" disabled={busy} onClick={onDone}>Cancel</Button>
            <Button type="submit" disabled={busy || !draft.trim()}>Rename</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

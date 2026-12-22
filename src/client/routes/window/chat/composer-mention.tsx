import { createContext, useCallback, useContext, useEffect, useRef, useState, type ComponentProps, type PointerEvent, type ReactNode } from "react";
import { ArrowUpRight, AtSign } from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { attachSelectStartGuard, clearDocumentSelection, NO_NATIVE_CALLOUT_CLASS, NO_TOUCH_CALLOUT_ONLY_CLASS } from "@/lib/touch-callout-guard";
import { BookmarkContextMenuItem } from "@/routes/bookmarks/BookmarkControls";
import type { Mention } from "@shared/mentions";
import { mentionSourceOf } from "./mention-sources";
import { ComposerMention, type ComposerMentionTarget } from "./composer-mention-target";
import { preventMentionTriggerFocus } from "./composer-mention-focus";

type UseMention = (id: string, excludeId: string | null, enabled?: boolean) => Mention | null;

/** Set only when this menu's close is a Mention being chosen. */
const MentionChosen = createContext<(() => void) | null>(null);

/** A dropdown whose Mention keeps the composer it just wrote focused. Radix
 *  otherwise returns focus to the trigger after the exit animation, later
 *  than any one-frame guess. Other items keep their existing close handler. */
export function MentionDropdownMenuContent({ onCloseAutoFocus, ...props }: ComponentProps<typeof DropdownMenuContent>) {
  const chosen = useRef(false);
  return (
    <MentionChosen.Provider value={() => { chosen.current = true; }}>
      <DropdownMenuContent
        {...props}
        onCloseAutoFocus={(event) => {
          preventMentionTriggerFocus(chosen, event);
          onCloseAutoFocus?.(event);
        }}
      />
    </MentionChosen.Provider>
  );
}

/**
 * A chip's menu, on a right-click or a long press on a touch screen: offers
 * Mention (where the surrounding conversation's composer accepts it), Open,
 * Bookmark (for live tasks, threads, and canvases — including in read-only or
 * worker conversations), and any kind-specific extras such as task status.
 * For gone resources or kinds without actions, keeps the browser's menu or
 * `fallback`. `children` is the chip's DOM element.
 */
export function ChipMenu({ kind, id, children, fallback }: { kind: string; id: string; children: ReactNode; fallback?: ReactNode }) {
  const target = useContext(ComposerMention);
  const source = mentionSourceOf(kind);
  const useMention = source?.useMention;
  if (!source || (!useMention && !source.bookmarkKind)) return <>{fallback ?? children}</>;
  return (
    <SourceChipMenu
      useMention={useMention}
      useExists={source.useExists}
      bookmarkKind={source.bookmarkKind}
      MenuItems={source.MenuItems}
      target={target}
      id={id}
      fallback={fallback}
    >
      {children}
    </SourceChipMenu>
  );
}

const useNoMention: UseMention = () => null;
const useNoExists = () => false;

/** One hook per chip: a chip's kind never changes. */
function SourceChipMenu({ useMention = useNoMention, useExists, bookmarkKind, MenuItems, target, id, children, fallback }: {
  useMention?: UseMention;
  useExists?: (id: string) => boolean;
  bookmarkKind?: "task" | "thread" | "canvas";
  MenuItems?: (props: { id: string }) => ReactNode;
  target: ComposerMentionTarget | null;
  id: string;
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const mention = useMention(id, target?.excludeId ?? null, Boolean(target));
  const useCheckExists = useExists ?? useNoExists;
  const existsFromHook = useCheckExists(id);
  const exists = useExists ? existsFromHook : mention !== null;
  const canMention = Boolean(target && mention);
  const canBookmark = Boolean(bookmarkKind && exists);
  const canOpen = target?.excludeId !== id;
  const trigger = useRef<HTMLElement>(null);
  const open = useRef(false);
  const [touchHolding, setTouchHolding] = useState(false);
  const detachSelectGuardRef = useRef<(() => void) | null>(null);

  const clearSelectGuard = useCallback(() => {
    detachSelectGuardRef.current?.();
    detachSelectGuardRef.current = null;
    setTouchHolding(false);
  }, []);

  useEffect(() => clearSelectGuard, [clearSelectGuard]);

  if (!canMention && !canBookmark) return <>{fallback ?? children}</>;

  const onTriggerPointerDown = (event: PointerEvent<HTMLElement>) => {
    clearSelectGuard();
    if (event.pointerType === "mouse") return;
    clearDocumentSelection();
    setTouchHolding(true);
    detachSelectGuardRef.current = attachSelectStartGuard(event.currentTarget, () => {
      detachSelectGuardRef.current = null;
      setTouchHolding(false);
    });
  };

  return (
    // Not modal: a modal menu's focus trap takes the cursor back from the
    // composer it has just been put in, and gives it to the chip on closing.
    // A non-modal one leaves focus that went outside it where it went.
    <ContextMenu
      modal={false}
      onOpenChange={(next) => {
        open.current = next;
        if (next) clearDocumentSelection();
      }}
    >
      <ContextMenuTrigger
        asChild
        ref={trigger}
        // Keep inline chips selectable at rest so copying surrounding prose
        // preserves referenced task/thread/canvas titles; suppress selection
        // only while a touch hold directly on the chip is in progress.
        className={touchHolding ? NO_NATIVE_CALLOUT_CLASS : NO_TOUCH_CALLOUT_ONLY_CLASS}
        onPointerDown={onTriggerPointerDown}
        onPointerUp={clearSelectGuard}
        onPointerCancel={clearSelectGuard}
        onContextMenu={() => { clearDocumentSelection(); }}
        // A click on the chip while its menu is open is the long press's
        // finger coming up, which a browser may take for a tap: it opens
        // nothing. (A mouse's click outside the menu closes it first.)
        onClickCapture={(event) => {
          if (!open.current) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        data-slot="chip-menu"
        className="min-w-[160px]"
        // The same finger's tap gives the chip focus: the menu stays for it.
        onFocusOutside={(event) => {
          if (event.target instanceof Node && trigger.current?.contains(event.target)) event.preventDefault();
        }}
      >
        {canMention && mention && (
          <ContextMenuItem onSelect={() => target!.insert(mention)}>
            <AtSign />
            <span>Mention</span>
          </ContextMenuItem>
        )}
        {/* The chip's own click: it opens where a click opens it. The menu
            is closing; its click is not a finger coming up. */}
        {canOpen && (
          <ContextMenuItem onSelect={() => { open.current = false; trigger.current?.click(); }}>
            <ArrowUpRight />
            <span>Open</span>
          </ContextMenuItem>
        )}
        {canBookmark && bookmarkKind && (
          <BookmarkContextMenuItem body={{ kind: bookmarkKind, targetId: id }} />
        )}
        {MenuItems && <MenuItems id={id} />}
      </ContextMenuContent>
    </ContextMenu>
  );
}

interface MentionMenuItemLook {
  menu?: "dropdown" | "context";
  /** The @ icon, where the menu's other items have icons. */
  icon?: boolean;
  /** A context menu's separator above it, drawn only with the item. */
  separated?: boolean;
}

/** The same Mention action in a resource's own menu (a canvas's ⋯, a task's
 *  ⋯, a panel tab's context menu). It appears only where the page provides
 *  a composer target and the resource can be named there. */
export function MentionMenuItem({ kind, id, ...look }: { kind: string; id: string } & MentionMenuItemLook) {
  const target = useContext(ComposerMention);
  const useMention = mentionSourceOf(kind)?.useMention;
  if (!target || !useMention) return null;
  return <SourceMentionMenuItem useMention={useMention} target={target} id={id} {...look} />;
}

function SourceMentionMenuItem({ useMention, target, id, menu = "dropdown", icon = true, separated = false }: {
  useMention: UseMention;
  target: ComposerMentionTarget;
  id: string;
} & MentionMenuItemLook) {
  const mention = useMention(id, target.excludeId);
  const chosen = useContext(MentionChosen);
  if (!mention) return null;
  const words = icon ? <><AtSign /><span>Mention</span></> : "Mention";
  const select = () => { chosen?.(); target.insert(mention); };
  if (menu === "context") {
    return (
      <>
        {separated && <ContextMenuSeparator />}
        <ContextMenuItem onSelect={select}>{words}</ContextMenuItem>
      </>
    );
  }
  return <DropdownMenuItem onSelect={select}>{words}</DropdownMenuItem>;
}

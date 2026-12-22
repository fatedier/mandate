import { lazy, useContext, useState, type ComponentProps, type ReactNode } from "react";
import type { Drawer } from "vaul";
import { LazyBoundary } from "@/components/LazyBoundary";
import { cn } from "@/lib/utils";
import { BottomSheetPrimitivesContext } from "./bottom-sheet-context";

let bottomSheetLoaded = false;

const LazyBottomSheetImpl = lazy(() =>
  import("./bottom-sheet-impl").then((m) => {
    bottomSheetLoaded = true;
    return { default: m.BottomSheetImpl };
  })
);

export interface BottomSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Above the body, below the handle. Must hold a `BottomSheetTitle`, which
   *  names the dialog (visually hidden where the header says it otherwise). */
  header: ReactNode;
  /** Scrolls once the sheet is pulled all the way up; until then a drag moves
   *  the sheet, not what is in it. */
  children: ReactNode;
  slot?: string;
  bodyClassName?: string;
  /** Controlled height: full (true) or half (false). Leave both out and the
   *  sheet keeps its own, starting at half on every opening. */
  full?: boolean;
  onFullChange?: (full: boolean) => void;
  /** Rests only at full height: a drag down springs back or closes it. For
   *  a sheet whose actions sit at its foot, which half height would put
   *  below the screen. */
  fullOnly?: boolean;
  /** Sizes to its content up to 70% of the viewport height instead of opening
   *  at full screen. Content scrolls immediately and dragging down dismisses. */
  fitContent?: boolean;
  /** When false, dragging, overlay clicks, and Escape cannot dismiss the sheet
   *  (e.g. while an in-flight save is settling). Defaults to true. */
  dismissible?: boolean;
  /** Esc, and the phone's Back with it (close-requests.ts): prevented, the
   *  sheet stays open (a sheet with levels steps back one instead). */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  /** Optional focus target when the sheet opens (evaluated once the lazy
   *  sheet content has mounted). Falls back to the sheet itself if omitted or null. */
  initialFocus?: () => HTMLElement | null;
  /** Where focus goes back to once it closes, for a sheet opened from a
   *  control that is not its trigger (a menu item): without it, focus is
   *  left on the page itself. A function is asked as it closes, for a
   *  control that may have been drawn anew meanwhile. */
  returnFocus?: HTMLElement | null | (() => HTMLElement | null);
}

/** Lazy wrapper around vaul's Drawer so desktop bundles never download or parse
 *  vaul until a mobile sheet actually opens. Once opened, the implementation
 *  stays mounted across close so vaul's dismiss transition and focus return
 *  behave identically to an eager sheet. */
export function BottomSheet(props: BottomSheetProps) {
  const [state, setState] = useState(() => ({
    prevOpen: props.open,
    hasOpened: props.open,
    openSeq: props.open ? 1 : 0
  }));
  if (props.open !== state.prevOpen) {
    setState({
      prevOpen: props.open,
      hasOpened: state.hasOpened || props.open,
      openSeq: props.open ? state.openSeq + 1 : state.openSeq
    });
  }
  if (!props.open && !(state.hasOpened && bottomSheetLoaded)) return null;
  return (
    <LazyBoundary
      overlay
      resetKey={`${state.openSeq}:${props.open ? "open" : "closed"}`}
      onDismiss={() => props.onOpenChange(false)}
    >
      <LazyBottomSheetImpl {...props} />
    </LazyBoundary>
  );
}

export function BottomSheetTitle({ className, children }: { className?: string; children: ReactNode }) {
  const primitives = useContext(BottomSheetPrimitivesContext);
  if (!primitives) return <span className={cn("font-semibold text-foreground", className)}>{children}</span>;
  const Title = primitives.Title;
  return <Title className={cn("font-semibold text-foreground", className)}>{children}</Title>;
}

export function BottomSheetClose(props: ComponentProps<typeof Drawer.Close>) {
  const primitives = useContext(BottomSheetPrimitivesContext);
  if (!primitives) return null;
  const Close = primitives.Close;
  return <Close {...props} />;
}

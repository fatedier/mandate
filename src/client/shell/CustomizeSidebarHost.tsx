import { lazy, useCallback, useState, type RefObject } from "react";
import { LazyBoundary } from "@/components/LazyBoundary";

let customizeSidebarLoaded = false;

const CustomizeSidebarDialog = lazy(() =>
  import("@/shell/CustomizeSidebarDialog").then((m) => {
    customizeSidebarLoaded = true;
    return { default: m.CustomizeSidebarDialog };
  })
);

/** Lazily mounts CustomizeSidebarDialog (and its @dnd-kit bundle) inside a
 *  dismissible LazyBoundary so a failed chunk load outside AppShell's route
 *  boundaries never crashes the shell. */
export function CustomizeSidebarHost({
  open,
  onOpenChange,
  returnFocusTo
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusTo?: RefObject<HTMLElement | null> | (() => HTMLElement | null);
}) {
  const [state, setState] = useState(() => ({
    prevOpen: open,
    hasOpened: open,
    openSeq: open ? 1 : 0
  }));
  if (open !== state.prevOpen) {
    setState({
      prevOpen: open,
      hasOpened: state.hasOpened || open,
      openSeq: open ? state.openSeq + 1 : state.openSeq
    });
  }

  const handleDismiss = useCallback(() => {
    onOpenChange(false);
    const target = typeof returnFocusTo === "function" ? returnFocusTo() : returnFocusTo?.current;
    if (target?.isConnected) queueMicrotask(() => target.focus());
  }, [onOpenChange, returnFocusTo]);

  if (!open && !(state.hasOpened && customizeSidebarLoaded)) return null;

  return (
    <LazyBoundary
      overlay
      resetKey={`${state.openSeq}:${open ? "open" : "closed"}`}
      onDismiss={handleDismiss}
    >
      <CustomizeSidebarDialog
        open={open}
        onOpenChange={onOpenChange}
        returnFocusTo={returnFocusTo}
      />
    </LazyBoundary>
  );
}

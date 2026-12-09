import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { NewThreadComposer } from "./NewThreadComposer";

/** Modal entry for starting a manager thread directly (opened from the sidebar's
 *  Threads "+" button or the Threads page's "New thread" button). Centered dialog
 *  on desktop; full-height bottom sheet on phone. Mounted once in AppShell so
 *  closing the mobile navigation drawer never unmounts it. */
export function NewThreadDialog() {
  const open = useNewThreadDialogStore((s) => s.open);
  const openSeq = useNewThreadDialogStore((s) => s.openSeq);
  const setOpen = useNewThreadDialogStore((s) => s.setOpen);
  const closeDialog = useNewThreadDialogStore((s) => s.closeDialog);
  const isMobile = useIsMobile();
  const composingRef = useRef(false);
  const navigatedRef = useRef(false);

  useEffect(() => {
    if (open) navigatedRef.current = false;
    else composingRef.current = false;
  }, [open, openSeq]);

  const handleCreated = () => {
    navigatedRef.current = true;
    closeDialog();
  };

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (composingRef.current || event.isComposing || event.keyCode === 229) {
      event.preventDefault();
    }
  };

  const compositionHandlers = {
    onCompositionStart: () => { composingRef.current = true; },
    onCompositionEnd: () => { window.setTimeout(() => { composingRef.current = false; }, 0); }
  };

  if (isMobile) {
    return (
      <BottomSheet
        open={open}
        onOpenChange={setOpen}
        fullOnly
        slot="new-thread-dialog"
        onEscapeKeyDown={handleEscapeKeyDown}
        returnFocus={() => (navigatedRef.current ? null : useNewThreadDialogStore.getState().returnFocusTo)}
        header={
          <div className="flex shrink-0 items-center justify-between px-4 pb-2">
            <BottomSheetTitle className="text-sm">New thread</BottomSheetTitle>
            <BottomSheetClose
              aria-label="Close"
              className="flex size-11 shrink-0 items-center justify-center rounded-md text-chrome transition-colors hover:bg-sel hover:text-foreground"
            >
              <X className="size-5" />
            </BottomSheetClose>
          </div>
        }
        bodyClassName="px-4 pb-4"
      >
        <div data-vaul-no-drag {...compositionHandlers}>
          <NewThreadComposer autoFocus focusKey={String(openSeq)} onCreated={handleCreated} />
        </div>
      </BottomSheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        data-slot="new-thread-dialog"
        aria-describedby={undefined}
        className="sm:max-w-xl"
        onEscapeKeyDown={handleEscapeKeyDown}
        onCloseAutoFocus={(event) => {
          if (navigatedRef.current) return;
          const target = useNewThreadDialogStore.getState().returnFocusTo;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
        {...compositionHandlers}
      >
        <DialogHeader>
          <DialogTitle>New thread</DialogTitle>
        </DialogHeader>
        <NewThreadComposer autoFocus focusKey={String(openSeq)} onCreated={handleCreated} />
      </DialogContent>
    </Dialog>
  );
}

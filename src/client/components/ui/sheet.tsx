"use client"

import * as React from "react"
import { hideOthers } from "aria-hidden"
import { XIcon } from "lucide-react"
import { Dialog as SheetPrimitive } from "radix-ui"
import { FocusScope, useComposedRefs } from "radix-ui/internal"

import { cn } from "@/lib/utils"
import { CloseRequests } from "@/lib/close-requests"

const SheetContext = React.createContext<{
  modal: boolean
  open: boolean
  triggerRef: React.RefObject<HTMLButtonElement | null>
}>({
  modal: true,
  open: false,
  triggerRef: { current: null },
})

const SHEET_OVERLAY_CLASS =
  // Closing holds where the fade ends (fill-mode-forwards): the sheet
  // leaves the page only when the page's script hears the animation
  // end, and until then a busy page (one a tap just opened) would show
  // it back as it was before the fade.
  "fixed inset-0 z-50 bg-black/50 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:fill-mode-forwards data-[state=open]:animate-in data-[state=open]:fade-in-0"

/** Shares Radix's own aria-hidden counter so overlapping or exiting Radix
 *  overlays (e.g. a fading dropdown or Mention closing both menu and drawer)
 *  coordinate background hiding without touching document.body styles. */
function NonModalAriaHidden({
  active,
  contentRef,
}: {
  active: boolean
  contentRef: React.RefObject<HTMLDivElement | null>
}): null {
  React.useEffect(() => {
    const content = contentRef.current
    if (!active || !content) return
    return hideOthers(content)
  }, [active, contentRef])
  return null
}

function isNestedOverlayTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return target.closest(
    '[data-sonner-toast], [data-slot="dropdown-menu-content"], [data-slot="dialog-content"], [data-slot="dialog-overlay"], [data-slot="context-menu-content"], [data-radix-popper-content-wrapper]'
  ) !== null
}

function Sheet({
  modal = true,
  open,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const isOpen = open ?? uncontrolledOpen
  const handleOpenChange = React.useCallback((next: boolean) => {
    if (open === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [open, onOpenChange])
  const ctx = React.useMemo(() => ({ modal, open: isOpen, triggerRef }), [modal, isOpen])
  return (
    <SheetContext.Provider value={ctx}>
      <SheetPrimitive.Root
        data-slot="sheet"
        modal={modal}
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </SheetContext.Provider>
  )
}

function SheetTrigger({
  ref,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  const { triggerRef } = React.useContext(SheetContext)
  const composedRef = useComposedRefs(triggerRef, ref)
  return <SheetPrimitive.Trigger ref={composedRef} data-slot="sheet-trigger" {...props} />
}

function SheetPortal({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />
}

function SheetOverlay({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(SHEET_OVERLAY_CLASS, className)}
      {...props}
    />
  )
}

function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onFocusOutside,
  onPointerDownOutside,
  ref,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: "top" | "right" | "bottom" | "left"
  showCloseButton?: boolean
}) {
  const { modal, open, triggerRef } = React.useContext(SheetContext)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const innerAutoFocusSuppressed = React.useRef(false)
  React.useEffect(() => {
    if (!open) innerAutoFocusSuppressed.current = false
  }, [open])
  const setContentRef = React.useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node
    if (typeof ref === "function") ref(node)
    else if (ref) ref.current = node
  }, [ref])

  const content = (
    <SheetPrimitive.Content
      ref={setContentRef}
      data-slot="sheet-content"
      onOpenAutoFocus={(event) => {
        if (modal) {
          onOpenAutoFocus?.(event)
          return
        }
        // Inner DialogContentNonModal's FocusScope shares this DOM node and
        // dispatches focusScope.autoFocusOnMount first. Suppress only that
        // first dispatch so the outer trapping FocusScope owns initial focus
        // after attaching its focusin listener.
        if (!innerAutoFocusSuppressed.current) {
          innerAutoFocusSuppressed.current = true
          event.preventDefault()
        }
      }}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event)
        // Non-modal Dialog skips trigger focus after an outside pointerdown
        // (such as dismissing via the backdrop). Match modal Dialog so focus
        // returns to the trigger unless the caller handed focus elsewhere.
        if (!modal && !event.defaultPrevented && triggerRef.current) {
          event.preventDefault()
          triggerRef.current.focus()
        }
      }}
      onFocusOutside={(event) => {
        onFocusOutside?.(event)
        // Match modal Dialog: portaled menus/dialogs opened from inside a
        // non-modal sheet move focus outside Content without dismissing it.
        if (!modal) event.preventDefault()
      }}
      onPointerDownOutside={(event) => {
        onPointerDownOutside?.(event)
        if (modal || event.defaultPrevented) return
        const original = event.detail.originalEvent
        if (original.button === 2 || (original.button === 0 && original.ctrlKey)) {
          event.preventDefault()
          return
        }
        if (isNestedOverlayTarget(original.target)) {
          event.preventDefault()
        }
      }}
      className={cn(
        // Held where the slide ends, as the overlay above.
        "fixed z-50 flex flex-col gap-4 bg-background shadow-lg data-[state=closed]:animate-out data-[state=closed]:duration-200 data-[state=closed]:fill-mode-forwards data-[state=open]:animate-in data-[state=open]:duration-300",
        // A side sheet starts below the top safe area: in full screen under
        // a camera cutout its title and close would sit under the camera
        // (env() is 0 otherwise, so this is top-0).
        side === "right" &&
          "top-[env(safe-area-inset-top,0px)] bottom-0 right-0 w-3/4 border-l data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right sm:max-w-sm",
        side === "left" &&
          "top-[env(safe-area-inset-top,0px)] bottom-0 left-0 w-3/4 border-r data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left sm:max-w-sm",
        side === "top" &&
          "inset-x-0 top-0 h-auto border-b data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top",
        side === "bottom" &&
          "inset-x-0 bottom-0 h-auto border-t data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
        className
      )}
      {...props}
    >
      <CloseRequests />
      {!modal && <NonModalAriaHidden active={open} contentRef={contentRef} />}
      {children}
      {showCloseButton && (
        <SheetPrimitive.Close className="hit absolute top-4 right-4 rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:pointer-events-none data-[state=open]:bg-secondary">
          <XIcon className="size-4" />
          <span className="sr-only">Close</span>
        </SheetPrimitive.Close>
      )}
    </SheetPrimitive.Content>
  )

  return (
    <SheetPortal>
      {modal ? (
        <SheetOverlay />
      ) : (
        <div
          data-slot="sheet-overlay"
          data-state={open ? "open" : "closed"}
          aria-hidden="true"
          className={cn(SHEET_OVERLAY_CLASS, "touch-none overscroll-none")}
        />
      )}
      {modal ? content : (
        // Non-modal Dialog disables Radix's focus trap; keep Tab cycling and
        // focus containment inside the sheet while open (automatically pausing
        // when a nested DropdownMenu or Dialog pushes onto FocusScope's stack).
        <FocusScope.Root
          asChild
          loop
          trapped={open}
          onMountAutoFocus={onOpenAutoFocus}
          onUnmountAutoFocus={(event) => event.preventDefault()}
        >
          {content}
        </FocusScope.Root>
      )}
    </SheetPortal>
  )
}

function SheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn("font-semibold text-foreground", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetTitle,
}

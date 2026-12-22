import * as React from "react"
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui"
import { Check, ChevronRight, Minus } from "lucide-react"
import { useComposedRefs } from "radix-ui/internal"

import { cn } from "@/lib/utils"
import { CloseRequests } from "@/lib/close-requests"

interface DropdownMenuTouchContextValue {
  toggleFromTouch: () => void
}

const DropdownMenuTouchContext = React.createContext<DropdownMenuTouchContextValue | null>(null)

const TOUCH_TAP_SLOP_PX = 10

function isTriggerDisabled(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  return (
    ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) ||
    el.getAttribute("aria-disabled") === "true" ||
    el.hasAttribute("data-disabled")
  )
}

function DropdownMenu({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const isControlled = openProp !== undefined
  const open = isControlled ? openProp : uncontrolledOpen

  const handleOpenChange = React.useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [isControlled, onOpenChange]
  )

  const toggleFromTouch = React.useCallback(() => {
    handleOpenChange(!open)
  }, [handleOpenChange, open])

  const touchContext = React.useMemo(
    () => ({ toggleFromTouch }),
    [toggleFromTouch]
  )

  return (
    <DropdownMenuTouchContext.Provider value={touchContext}>
      <DropdownMenuPrimitive.Root
        data-slot="dropdown-menu"
        open={open}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </DropdownMenuTouchContext.Provider>
  )
}

function DropdownMenuTrigger({
  disabled,
  onPointerDown,
  onPointerMove,
  onPointerCancel,
  onClick,
  onKeyDown,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  const touchCtx = React.useContext(DropdownMenuTouchContext)
  // Radix's DropdownMenuTrigger toggles on pointerdown for every pointerType,
  // which hijacks touch scrolls that start on a trigger button (such as a chat
  // reply's overflow menu). Defer touch interactions to confirmed clicks
  // (matching Radix's SelectTrigger) while keeping mouse pointerdown and
  // keyboard activation unchanged.
  const touchStartRef = React.useRef<{ pointerId: number; x: number; y: number } | null>(null)

  return (
    <DropdownMenuPrimitive.Trigger
      data-slot="dropdown-menu-trigger"
      disabled={disabled}
      onPointerDown={(event) => {
        onPointerDown?.(event)
        if (event.pointerType === "touch") {
          const isDisabled = Boolean(disabled) || isTriggerDisabled(event.currentTarget)
          if (touchCtx && event.button === 0 && !event.ctrlKey && !event.defaultPrevented) {
            touchStartRef.current = isDisabled
              ? null
              : {
                  pointerId: event.pointerId,
                  x: event.clientX,
                  y: event.clientY
                }
            // Prevent Radix's composed pointerdown handler from opening the
            // menu before the browser knows whether this touch is a tap or a
            // scroll gesture (and when disabled is set on an asChild element).
            event.preventDefault()
          } else {
            touchStartRef.current = null
          }
        } else {
          touchStartRef.current = null
        }
      }}
      onPointerMove={(event) => {
        const start = touchStartRef.current
        if (start && event.pointerId === start.pointerId) {
          if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > TOUCH_TAP_SLOP_PX) {
            touchStartRef.current = null
          }
        }
        onPointerMove?.(event)
      }}
      onPointerCancel={(event) => {
        if (touchStartRef.current?.pointerId === event.pointerId) {
          touchStartRef.current = null
        }
        onPointerCancel?.(event)
      }}
      onKeyDown={(event) => {
        touchStartRef.current = null
        onKeyDown?.(event)
      }}
      onClick={(event) => {
        const wasTouchTap = touchStartRef.current !== null
        touchStartRef.current = null
        onClick?.(event)
        if (
          wasTouchTap &&
          touchCtx &&
          !disabled &&
          !isTriggerDisabled(event.currentTarget) &&
          !event.defaultPrevented
        ) {
          touchCtx.toggleFromTouch()
        }
      }}
      {...props}
    />
  )
}

function DropdownMenuContent({
  className,
  sideOffset = 4,
  onCloseAutoFocus,
  onKeyDownCapture,
  onPointerDownCapture,
  onEscapeKeyDown,
  onPointerDownOutside,
  ref,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  // Whether the open menu was last used from the keyboard.
  const fromKeyboard = React.useRef(false)
  const own = React.useRef<HTMLDivElement>(null)
  const refs = useComposedRefs(own, ref)
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        ref={refs}
        data-slot="dropdown-menu-content"
        sideOffset={sideOffset}
        // A press on the menu's own button is the button's: it opens or
        // shuts the menu (as Radix's popover has it). Left to the layer, a
        // press there while the menu fades out, shut by one of its items,
        // opened it again and was then taken for a press outside, which shut
        // it at once. The content names its button (aria-labelledby).
        onPointerDownOutside={(event) => {
          const button = own.current?.getAttribute("aria-labelledby")
          if (button && document.getElementById(button)?.contains(event.target as Node)) event.preventDefault()
          onPointerDownOutside?.(event)
        }}
        // Radix calls .focus() on the trigger when the menu closes; Chrome's
        // focus-visible heuristic flags that programmatic focus as
        // keyboard-style, so after a click a focus ring lingers on the
        // trigger until the user clicks elsewhere a second time. So focus
        // goes back only to a menu last used from the keyboard (Esc, Enter
        // on an item), where the ring is wanted and the next Tab carries on
        // from the trigger rather than from the top of the page. A caller's
        // own onCloseAutoFocus runs after this rule: a default it finds
        // prevented means the menu was last used with a pointer.
        onKeyDownCapture={(event) => {
          fromKeyboard.current = true
          onKeyDownCapture?.(event)
        }}
        // Heard on the document: an Esc pressed before the menu has moved
        // focus into itself lands on the trigger, outside the content.
        onEscapeKeyDown={(event) => {
          fromKeyboard.current = true
          onEscapeKeyDown?.(event)
        }}
        onPointerDownCapture={(event) => {
          fromKeyboard.current = false
          onPointerDownCapture?.(event)
        }}
        onCloseAutoFocus={(event) => {
          const keyboard = fromKeyboard.current
          fromKeyboard.current = false
          if (!keyboard) event.preventDefault()
          onCloseAutoFocus?.(event)
        }}
        className={cn(
          "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[8rem] max-w-[calc(100vw-2rem)] origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border border-border-popover bg-popover p-1 text-popover-foreground shadow-popover data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      >
        <CloseRequests />
        {children}
      </DropdownMenuPrimitive.Content>
    </DropdownMenuPrimitive.Portal>
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-xs px-2 py-1.5 text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 outline-hidden select-none focus:bg-sel focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 data-[variant=destructive]:text-btn-soft-destructive-fg data-[variant=destructive]:focus:bg-btn-soft-destructive-bg-hover data-[variant=destructive]:focus:text-btn-soft-destructive-fg-hover [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-chrome data-[variant=destructive]:*:[svg]:text-btn-soft-destructive-fg! data-[variant=destructive]:focus:*:[svg]:text-btn-soft-destructive-fg-hover!",
        className
      )}
      {...props}
    />
  )
}

/** One choice among several: its items show which one holds. */
function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return <DropdownMenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />
}

/** A choice in a radio group: an item, with a check where it holds. */
function DropdownMenuRadioItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem>) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-xs py-1.5 pr-2 pl-7 text-xs pointer-coarse:min-h-11 outline-hidden select-none focus:bg-sel focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className
      )}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          <Check className="size-3.5" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-xs py-1.5 pr-2 pl-7 text-xs pointer-coarse:min-h-11 outline-hidden select-none focus:bg-sel focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className
      )}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          {props.checked === "indeterminate" ? <Minus className="size-3.5" /> : <Check className="size-3.5" />}
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border-soft", className)}
      {...props}
    />
  )
}

function DropdownMenuGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

/** A group's heading inside a menu: names the items under it, not one itself. */
function DropdownMenuLabel({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      className={cn("px-2 pt-2 pb-1 text-2xs font-semibold text-muted-foreground", className)}
      {...props}
    />
  )
}

/** A submenu: its trigger is an item that opens it (a press, a hover, or
 *  the right arrow); its content sits beside the menu. */
function DropdownMenuSub({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>) {
  return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger>) {
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot="dropdown-menu-sub-trigger"
      className={cn(
        "flex cursor-default items-center gap-2 rounded-xs px-2 py-1.5 text-xs pointer-coarse:min-h-11 outline-hidden select-none focus:bg-sel focus:text-foreground data-[state=open]:bg-sel data-[state=open]:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-chrome",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRight aria-hidden className="ml-auto size-3.5 text-faint" />
    </DropdownMenuPrimitive.SubTrigger>
  )
}

function DropdownMenuSubContent({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.SubContent
        data-slot="dropdown-menu-sub-content"
        className={cn(
          "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[8rem] max-w-[calc(100vw-2rem)] origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border border-border-popover bg-popover p-1 text-popover-foreground shadow-popover data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  )
}

export {
  DropdownMenu,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
}

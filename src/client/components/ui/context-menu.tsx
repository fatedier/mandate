import * as React from "react"
import { ChevronRight } from "lucide-react"
import { ContextMenu as ContextMenuPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { CloseRequests } from "@/lib/close-requests"

// The right-click menu, styled as the dropdown menu is (dropdown-menu.tsx).
// Radix layers it: inside a modal dialog it keeps its own pointer events and
// focus, and it portals out of whatever clips or masks its trigger.

function ContextMenu({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Root>) {
  return <ContextMenuPrimitive.Root data-slot="context-menu" {...props} />
}

function ContextMenuTrigger({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  return <ContextMenuPrimitive.Trigger data-slot="context-menu-trigger" {...props} />
}

function ContextMenuContent({ className, children, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Content>) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        data-slot="context-menu-content"
        className={cn(
          "z-50 max-h-(--radix-context-menu-content-available-height) min-w-[8rem] max-w-[calc(100vw-2rem)] origin-(--radix-context-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border border-border-popover bg-popover p-1 text-popover-foreground shadow-popover data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      >
        <CloseRequests />
        {children}
      </ContextMenuPrimitive.Content>
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuItem({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Item>) {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-xs px-2 py-1.5 text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 outline-hidden select-none focus:bg-sel focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-chrome",
        className
      )}
      {...props}
    />
  )
}

function ContextMenuRadioGroup({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.RadioGroup>) {
  return <ContextMenuPrimitive.RadioGroup data-slot="context-menu-radio-group" {...props} />
}

function ContextMenuRadioItem({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.RadioItem>) {
  return (
    <ContextMenuPrimitive.RadioItem
      data-slot="context-menu-radio-item"
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-xs px-2 py-1.5 text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 outline-hidden select-none focus:bg-sel focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-chrome",
        className
      )}
      {...props}
    />
  )
}

function ContextMenuLabel({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Label>) {
  return (
    <ContextMenuPrimitive.Label
      data-slot="context-menu-label"
      className={cn("px-2 pt-2 pb-1 text-2xs font-semibold text-muted-foreground", className)}
      {...props}
    />
  )
}

function ContextMenuSeparator({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border-soft", className)}
      {...props}
    />
  )
}

function ContextMenuSub({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Sub>) {
  return <ContextMenuPrimitive.Sub data-slot="context-menu-sub" {...props} />
}

function ContextMenuSubTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubTrigger>) {
  return (
    <ContextMenuPrimitive.SubTrigger
      data-slot="context-menu-sub-trigger"
      className={cn(
        "flex cursor-default items-center gap-2 rounded-xs px-2 py-1.5 text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 outline-hidden select-none focus:bg-sel focus:text-foreground data-[state=open]:bg-sel data-[state=open]:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-chrome",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRight aria-hidden className="ml-auto size-3.5 text-faint" />
    </ContextMenuPrimitive.SubTrigger>
  )
}

function ContextMenuSubContent({
  className,
  collisionPadding = 8,
  ref,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubContent>) {
  const cleanupRef = React.useRef<(() => void) | null>(null)

  React.useEffect(() => () => {
    cleanupRef.current?.()
    cleanupRef.current = null
  }, [])

  // Radix flips a submenu between left and right, but when neither side of the
  // parent menu has room on a narrow phone viewport (e.g. 320-390 px), Popper
  // does not shift along the horizontal main axis. Attach clamping in the
  // callback ref because SubContent mounts lazily inside its Portal on open.
  const setRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      cleanupRef.current?.()
      cleanupRef.current = null
      if (typeof ref === "function") ref(node)
      else if (ref) ref.current = node
      if (!node) return
      const wrapper = node.parentElement
      if (!wrapper) return
      const pad = typeof collisionPadding === "number" ? collisionPadding : 8

      const clamp = () => {
        const rect = wrapper.getBoundingClientRect()
        if (rect.width === 0) return
        const vw = window.innerWidth
        let dx = 0
        if (rect.right > vw - pad) dx = Math.floor(vw - pad - rect.right)
        if (rect.left + dx < pad) dx = Math.ceil(pad - rect.left)
        node.style.left = dx !== 0 ? `${dx}px` : ""
      }

      clamp()
      const raf = requestAnimationFrame(clamp)
      const observer = new MutationObserver(clamp)
      observer.observe(wrapper, { attributes: true, attributeFilter: ["style"] })
      window.addEventListener("resize", clamp)
      cleanupRef.current = () => {
        cancelAnimationFrame(raf)
        observer.disconnect()
        window.removeEventListener("resize", clamp)
        node.style.left = ""
      }
    },
    [ref, collisionPadding]
  )

  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.SubContent
        ref={setRef}
        data-slot="context-menu-sub-content"
        collisionPadding={collisionPadding}
        className={cn(
          "relative z-50 max-h-(--radix-context-menu-content-available-height) max-w-[calc(100vw-16px)] min-w-[8rem] origin-(--radix-context-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border border-border-popover bg-popover p-1 text-popover-foreground shadow-popover data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  )
}

export {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger
}

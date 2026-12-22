"use client"

import * as React from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { TOOLTIP_DELAY_MS, TOOLTIP_SKIP_DELAY_MS } from "@/lib/tooltip-delay"

/** Window after touch input during which synthetic mouse `pointermove` events
 *  emitted by mobile/foldable browsers are ignored for hover tooltips. */
const SYNTHETIC_MOUSE_GUARD_MS = 700

let modalityInstalled = false
let lastInteraction: "keyboard" | "pointer" | null = null
let lastTouchAt = -Infinity

const KEYBOARD_NAV_KEYS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
])

function recordPointerModality(isTouch: boolean): void {
  lastInteraction = "pointer"
  if (isTouch) {
    lastTouchAt = Date.now()
  }
}

function ensureModalityTracking(): void {
  if (modalityInstalled || typeof window === "undefined") return
  modalityInstalled = true
  window.addEventListener(
    "keydown",
    (event) => {
      if (!KEYBOARD_NAV_KEYS.has(event.key)) return
      lastInteraction = "keyboard"
    },
    true
  )
  window.addEventListener(
    "pointerdown",
    (event) => {
      recordPointerModality(event.pointerType === "touch")
    },
    true
  )
  window.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerType === "touch") {
        recordPointerModality(true)
      }
    },
    true
  )
  window.addEventListener(
    "touchstart",
    () => {
      recordPointerModality(true)
    },
    { capture: true, passive: true }
  )
  window.addEventListener(
    "touchend",
    () => {
      recordPointerModality(true)
    },
    { capture: true, passive: true }
  )
}

function isKeyboardFocus(target: EventTarget | null): boolean {
  if (lastInteraction === "pointer") return false
  if (lastInteraction === "keyboard") return true
  if (target instanceof Element) {
    try {
      return target.matches(":focus-visible")
    } catch {
      return false
    }
  }
  return false
}

function TooltipProvider({
  delayDuration = TOOLTIP_DELAY_MS,
  skipDelayDuration = TOOLTIP_SKIP_DELAY_MS,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  React.useEffect(() => {
    ensureModalityTracking()
  }, [])

  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      {...props}
    />
  )
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({
  onPointerDown,
  onPointerMove,
  onFocus,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  React.useEffect(() => {
    ensureModalityTracking()
  }, [])

  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      onPointerDown={(event) => {
        recordPointerModality(event.pointerType === "touch")
        onPointerDown?.(event)
      }}
      onPointerMove={(event) => {
        onPointerMove?.(event)
        if (event.defaultPrevented) return
        if (
          event.pointerType === "touch" ||
          Date.now() - lastTouchAt < SYNTHETIC_MOUSE_GUARD_MS
        ) {
          event.preventDefault()
        }
      }}
      onFocus={(event) => {
        onFocus?.(event)
        if (event.defaultPrevented) return
        // Suppress Radix Tooltip's zero-delay focus open when focus came from
        // a touch tap (pointerdown -> pointerup -> focus -> click) or mouse
        // interaction so collapsed sidebar icons never flash a tooltip on tap.
        if (!isKeyboardFocus(event.currentTarget)) {
          event.preventDefault()
        }
      }}
      {...props}
    />
  )
}

function TooltipContent({
  className,
  sideOffset = 6,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          "z-50 w-fit origin-(--radix-tooltip-content-transform-origin) animate-in rounded-xs border border-tooltip-border bg-tooltip-bg px-2.5 py-1 text-2xs font-medium text-balance text-tooltip-fg shadow-popover fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
          className
        )}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }

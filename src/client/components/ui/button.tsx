import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

const buttonVariants = cva(
  "hit relative inline-flex shrink-0 items-center justify-center gap-2 rounded-[7px] border border-transparent text-[13.5px] font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform,translate,scale] duration-150 outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/45 motion-safe:active:translate-y-[0.5px] motion-safe:active:scale-[0.988] disabled:pointer-events-none disabled:opacity-45 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          "border-btn-primary-border bg-btn-primary text-btn-primary-fg shadow-btn-primary hover:bg-btn-primary-hover active:bg-btn-primary-active",
        secondary:
          "border-btn-secondary-border bg-btn-secondary text-btn-secondary-fg shadow-btn-secondary hover:border-btn-secondary-border-hover hover:bg-btn-secondary-hover hover:text-foreground",
        destructive:
          "border-btn-destructive-border bg-btn-destructive text-btn-destructive-fg shadow-btn-destructive hover:bg-btn-destructive-hover focus-visible:ring-destructive/25 dark:focus-visible:ring-destructive/40",
        "soft-destructive":
          "border-btn-soft-destructive-border bg-transparent text-btn-soft-destructive-fg hover:border-btn-soft-destructive-border-hover hover:bg-btn-soft-destructive-bg-hover hover:text-btn-soft-destructive-fg-hover focus-visible:ring-destructive/25 dark:focus-visible:ring-destructive/40",
        outline:
          "border-btn-outline-border bg-btn-outline text-btn-outline-fg shadow-btn-outline hover:border-btn-outline-border-hover hover:bg-btn-outline-hover hover:text-foreground",
        ghost:
          "text-muted-foreground hover:bg-sel hover:text-foreground",
      },
      // Four steps, 4px apart: 28 / 32 / 36 / 40.
      size: {
        default: "h-9 px-3.5 py-2 has-[>svg]:px-3",
        xs: "h-7 gap-1.5 rounded-[6px] px-2.5 text-2xs has-[>svg]:px-2 [&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-8 gap-1.5 rounded-[7px] px-3 text-[12.5px] has-[>svg]:px-2.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 rounded-[7px] px-5 text-sm has-[>svg]:px-4",
        icon: "size-9 rounded-[7px]",
        "icon-xs": "size-7 rounded-[6px] [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-8 rounded-[7px]",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button }

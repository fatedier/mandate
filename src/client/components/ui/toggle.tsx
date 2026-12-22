"use client"

import { cva } from "class-variance-authority"

const toggleVariants = cva(
  "hit relative inline-flex items-center justify-center gap-2 rounded-[6px] text-[12.5px] font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow] duration-150 outline-none text-chrome hover:bg-sel hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-45 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[state=on]:bg-sel data-[state=on]:text-foreground dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        outline:
          "border border-transparent bg-transparent text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=on]:border-seg-thumb-border data-[state=on]:bg-seg-thumb data-[state=on]:text-foreground data-[state=on]:shadow-seg-thumb",
      },
      size: {
        default: "h-8 min-w-8 px-2.5",
        sm: "h-7 min-w-7 px-2.5 text-2xs",
        lg: "h-9 min-w-9 px-3 text-[13.5px]",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export { toggleVariants }

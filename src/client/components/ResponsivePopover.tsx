import { useState, type ComponentPropsWithoutRef, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { BottomSheet, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/useIsMobile";

/** Props passed to the trigger control: click + dialog hint on phones, empty
 *  on desktop where Radix `PopoverTrigger asChild` wires the button directly. */
export type ResponsivePopoverTriggerProps = {
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  "aria-haspopup"?: "dialog";
};

export interface ResponsivePopoverContext {
  open: boolean;
  close: () => void;
  isMobile: boolean;
}

export interface ResponsivePopoverProps {
  /** Accessible title announced by the mobile sheet (and desktop popover `aria-label`). */
  title: string;
  /** The control that opens the card; spread `props` onto the trigger element. */
  trigger: (props: ResponsivePopoverTriggerProps) => ReactElement;
  /** Controlled open state; omitted, manages state internally. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** `data-slot` on desktop `PopoverContent`. */
  popoverSlot?: string;
  /** `data-slot` on mobile `BottomSheet`. Defaults to `popoverSlot`. */
  sheetSlot?: string;
  popoverSide?: ComponentPropsWithoutRef<typeof PopoverContent>["side"];
  popoverAlign?: ComponentPropsWithoutRef<typeof PopoverContent>["align"];
  popoverCollisionPadding?: number;
  popoverClassName?: string;
  /** Extra props forwarded to desktop `PopoverContent` (e.g. gesture stop handlers). */
  popoverProps?: Omit<ComponentPropsWithoutRef<typeof PopoverContent>, "side" | "align" | "collisionPadding" | "className" | "aria-label">;
  /** Optional header chrome rendered at the top of the desktop popover. */
  popoverHeader?: ReactNode | ((ctx: ResponsivePopoverContext) => ReactNode);
  /** Class name for the desktop body wrapper; when omitted, `children` renders directly inside `PopoverContent`. */
  popoverBodyClassName?: string;
  popoverBodyTabIndex?: number;
  /** Optional footer chrome rendered at the bottom of the desktop popover. */
  popoverFooter?: ReactNode | ((ctx: ResponsivePopoverContext) => ReactNode);
  /** Custom mobile sheet header (must include `<BottomSheetTitle>`); defaults to a visually hidden `<BottomSheetTitle>{title}</BottomSheetTitle>`. */
  sheetHeader?: ReactNode | ((ctx: ResponsivePopoverContext) => ReactNode);
  sheetBodyClassName?: string;
  /** Size the mobile BottomSheet to its content up to 70dvh instead of snapping at half/full. */
  sheetFitContent?: boolean;
  children: ReactNode | ((ctx: ResponsivePopoverContext) => ReactNode);
}

/**
 * Trigger-owned overlay card: renders a Radix `Popover` on desktop and a
 * `BottomSheet` on phones, automatically returning keyboard focus to the
 * clicked trigger when the mobile sheet closes.
 */
export function ResponsivePopover({
  title,
  trigger,
  open: controlledOpen,
  onOpenChange,
  popoverSlot,
  sheetSlot,
  popoverSide,
  popoverAlign,
  popoverCollisionPadding,
  popoverClassName,
  popoverProps,
  popoverHeader,
  popoverBodyClassName,
  popoverBodyTabIndex,
  popoverFooter,
  sheetHeader,
  sheetBodyClassName,
  sheetFitContent,
  children
}: ResponsivePopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const isMobile = useIsMobile();

  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const ctx: ResponsivePopoverContext = { open, close: () => setOpen(false), isMobile };
  const resolve = (node: ReactNode | ((c: ResponsivePopoverContext) => ReactNode)) =>
    typeof node === "function" ? node(ctx) : node;

  if (isMobile) {
    return (
      <>
        {trigger({
          onClick: (event) => {
            setOpener(event.currentTarget);
            setOpen(true);
          },
          "aria-haspopup": "dialog"
        })}
        <BottomSheet
          open={open}
          onOpenChange={setOpen}
          returnFocus={opener}
          slot={sheetSlot ?? popoverSlot}
          fitContent={sheetFitContent}
          header={sheetHeader !== undefined ? resolve(sheetHeader) : <BottomSheetTitle className="sr-only">{title}</BottomSheetTitle>}
          bodyClassName={sheetBodyClassName}
        >
          {resolve(children)}
        </BottomSheet>
      </>
    );
  }

  const body = resolve(children);
  const header = popoverHeader !== undefined ? resolve(popoverHeader) : null;
  const footer = popoverFooter !== undefined ? resolve(popoverFooter) : null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger({})}</PopoverTrigger>
      <PopoverContent
        {...popoverProps}
        data-slot={popoverSlot}
        aria-label={title}
        side={popoverSide}
        align={popoverAlign}
        collisionPadding={popoverCollisionPadding}
        className={popoverClassName}
      >
        {header}
        {popoverBodyClassName !== undefined || popoverBodyTabIndex !== undefined
          ? <div tabIndex={popoverBodyTabIndex} className={popoverBodyClassName}>{body}</div>
          : body}
        {footer}
      </PopoverContent>
    </Popover>
  );
}

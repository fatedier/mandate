import * as React from "react";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, X } from "lucide-react";
import { Select as SelectPrimitive } from "radix-ui";

import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cn } from "@/lib/utils";
import { CloseRequests } from "@/lib/close-requests";

const EMPTY_VALUE = "__mandate_select_empty__";

const TRIGGER_CLASS =
  "hit relative flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-[7px] border border-field-border bg-field-bg px-3 text-[13.5px] text-foreground shadow-field outline-none transition-[border-color,box-shadow,background-color] duration-150 hover:border-field-border-hover focus:border-ring focus:ring-[3px] focus:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50 data-[placeholder]:text-muted-foreground [&>span]:min-w-0 [&>span]:truncate";

function Select({ ...props }: React.ComponentProps<typeof SelectPrimitive.Root>) {
  return <SelectPrimitive.Root data-slot="select" {...props} />;
}

function SelectValue({ ...props }: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />;
}

function SelectTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger>) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      className={cn(TRIGGER_CLASS, className)}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDownIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn("flex cursor-default items-center justify-center py-1 pointer-coarse:hidden", className)}
      {...props}
    >
      <ChevronUpIcon className="h-4 w-4" />
    </SelectPrimitive.ScrollUpButton>
  );
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn("flex cursor-default items-center justify-center py-1 pointer-coarse:hidden", className)}
      {...props}
    >
      <ChevronDownIcon className="h-4 w-4" />
    </SelectPrimitive.ScrollDownButton>
  );
}

function SelectContent({
  className,
  children,
  position = "popper",
  open,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content> & {
  /** Radix keeps a closed list's content mounted in a detached fragment, so
   *  only the select's own open state says it shows. */
  open: boolean;
}) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        data-slot="select-content"
        position={position}
        className={cn(
          "z-50 max-h-[min(24rem,var(--radix-select-content-available-height))] min-w-[8rem] overflow-hidden rounded-md border border-border-popover bg-popover text-popover-foreground shadow-popover data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          position === "popper" &&
            "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
          className
        )}
        {...props}
      >
        {open ? <CloseRequests /> : null}
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          className={cn(
            "p-1",
            position === "popper" &&
              "w-full min-w-[var(--radix-select-trigger-width)]"
          )}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

function SelectItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        "relative flex w-full cursor-default select-none items-center gap-2 rounded-xs py-1.5 pr-8 pl-2 text-xs pointer-coarse:min-h-11 outline-none focus:bg-sel focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className
      )}
      {...props}
    >
      <SelectPrimitive.ItemText asChild>
        <span className="min-w-0 truncate">{children}</span>
      </SelectPrimitive.ItemText>
      <span className="absolute right-2 flex h-3.5 w-3.5 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <CheckIcon className="h-4 w-4" />
        </SelectPrimitive.ItemIndicator>
      </span>
    </SelectPrimitive.Item>
  );
}

type SimpleSelectOption = {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
};

function SimpleSelect({
  value,
  options,
  placeholder,
  disabled,
  className,
  contentClassName,
  itemClassName,
  "aria-label": ariaLabel,
  onValueChange
}: {
  value: string;
  options: ReadonlyArray<SimpleSelectOption>;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  contentClassName?: string;
  itemClassName?: string;
  "aria-label"?: string;
  onValueChange: (value: string) => void;
}) {
  // An empty value no option holds is unset: Radix shows the placeholder for
  // "" itself. Mapped to the stand-in, it matched no item and showed an empty
  // box. An option that holds "" ("Any purpose") keeps the stand-in.
  const selected = options.find((option) => option.value === value);
  const unset = value === "" && !selected;
  const [open, setOpen] = React.useState(false);
  const isMobile = useIsMobile();
  const listboxId = React.useId();
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const listboxRef = React.useRef<HTMLDivElement>(null);
  const openedByKeyboardRef = React.useRef(false);
  const typeaheadRef = React.useRef("");
  const typeaheadTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetTypeahead = React.useCallback(() => {
    typeaheadRef.current = "";
    if (typeaheadTimerRef.current !== null) {
      clearTimeout(typeaheadTimerRef.current);
      typeaheadTimerRef.current = null;
    }
  }, []);

  const pushTypeahead = React.useCallback((key: string): string => {
    const next = typeaheadRef.current + key;
    typeaheadRef.current = next;
    if (typeaheadTimerRef.current !== null) clearTimeout(typeaheadTimerRef.current);
    typeaheadTimerRef.current = setTimeout(() => {
      typeaheadRef.current = "";
      typeaheadTimerRef.current = null;
    }, 1000);
    return next;
  }, []);

  React.useEffect(() => resetTypeahead, [resetTypeahead]);

  React.useEffect(() => {
    resetTypeahead();
  }, [open, resetTypeahead]);

  React.useEffect(() => {
    if (!open) openedByKeyboardRef.current = false;
  }, [open]);

  // On phones, present choices in a content-fitted BottomSheet (matching
  // SearchSelect) instead of Radix's popper menu, whose scroll buttons and
  // viewport pointer handling fight native touch scrolling.
  if (isMobile) {
    const onListboxKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      const list = listboxRef.current;
      if (!list) return;
      const enabled = [...list.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')];
      if (enabled.length === 0) return;

      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        resetTypeahead();
        const activeIndex = enabled.indexOf(document.activeElement as HTMLButtonElement);
        let nextIndex: number;
        if (event.key === "Home") {
          nextIndex = 0;
        } else if (event.key === "End") {
          nextIndex = enabled.length - 1;
        } else if (activeIndex < 0) {
          const selectedIndex = enabled.findIndex((el) => el.getAttribute("aria-selected") === "true");
          nextIndex = selectedIndex >= 0 ? selectedIndex : 0;
        } else {
          nextIndex = (activeIndex + (event.key === "ArrowDown" ? 1 : enabled.length - 1)) % enabled.length;
        }
        enabled[nextIndex]?.focus();
        return;
      }

      const isTypingAhead = typeaheadRef.current !== "";
      const isModifierKey = event.ctrlKey || event.altKey || event.metaKey;
      if (!isModifierKey && event.key.length === 1 && (event.key !== " " || isTypingAhead)) {
        // Prevent Space from activating the focused option button mid-typeahead.
        if (event.key === " ") event.preventDefault();
        const search = pushTypeahead(event.key);
        const activeEl = enabled.includes(document.activeElement as HTMLButtonElement)
          ? (document.activeElement as HTMLButtonElement)
          : undefined;
        const match = findNextTypeaheadMatch(
          enabled.map((el) => ({ item: el, text: el.textContent ?? "" })),
          search,
          activeEl
        );
        match?.focus();
      }
    };

    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          role="combobox"
          data-slot="select-trigger"
          data-state={open ? "open" : "closed"}
          data-placeholder={unset ? "" : undefined}
          aria-label={ariaLabel}
          aria-autocomplete="none"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          disabled={disabled}
          onPointerDown={() => {
            openedByKeyboardRef.current = false;
          }}
          onClick={(event) => {
            if (event.detail !== 0) openedByKeyboardRef.current = false;
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (disabled) return;
            const isTypingAhead = typeaheadRef.current !== "";
            const isModifierKey = event.ctrlKey || event.altKey || event.metaKey;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              resetTypeahead();
              openedByKeyboardRef.current = true;
              setOpen(true);
              return;
            }
            if (event.key === "Enter" || (event.key === " " && !isTypingAhead)) {
              resetTypeahead();
              openedByKeyboardRef.current = true;
              return;
            }
            if (!isModifierKey && event.key.length === 1) {
              // Keep Space inside an active typeahead query instead of opening the sheet.
              if (event.key === " ") event.preventDefault();
              const search = pushTypeahead(event.key);
              const enabledOptions = options
                .filter((option) => !option.disabled)
                .map((option) => ({ item: option, text: optionText(option.label) }));
              const currentOption = selected && !selected.disabled ? selected : undefined;
              const match = findNextTypeaheadMatch(enabledOptions, search, currentOption);
              if (match && match.value !== value) {
                onValueChange(match.value);
              }
            }
          }}
          className={cn(TRIGGER_CLASS, "text-left", className)}
        >
          <span>{selected ? selected.label : (placeholder ?? value)}</span>
          <ChevronDownIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
        <BottomSheet
          open={open}
          onOpenChange={setOpen}
          slot="select-sheet"
          fitContent
          initialFocus={() => {
            if (!openedByKeyboardRef.current) return null;
            const list = listboxRef.current;
            if (!list) return null;
            return (
              list.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]:not(:disabled)') ??
              list.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled)')
            );
          }}
          returnFocus={() => triggerRef.current}
          bodyClassName="flex flex-col overflow-y-auto px-2 py-1.5"
          header={
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-soft pl-4 pr-1.5">
              <BottomSheetTitle className="truncate text-xs font-medium text-foreground">
                {ariaLabel ?? placeholder ?? "Select"}
              </BottomSheetTitle>
              <BottomSheetClose
                aria-label="Close"
                className="flex size-11 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <X className="size-5" aria-hidden />
              </BottomSheetClose>
            </div>
          }
        >
          <div
            ref={listboxRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            onKeyDown={onListboxKeyDown}
            className="flex flex-col gap-0.5"
          >
            {options.map((option, idx) => {
              const isSelected = !unset && option.value === value;
              return (
                <button
                  key={`${option.value}:${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-slot="select-item"
                  disabled={option.disabled}
                  onClick={() => {
                    // Match Radix Select: reselecting the active value closes
                    // without firing onValueChange (preset pickers reset fields on change).
                    if (!isSelected) onValueChange(option.value);
                    setOpen(false);
                  }}
                  className={cn(
                    "relative flex min-h-11 w-full cursor-pointer select-none items-center gap-2 rounded-md py-2 pr-9 pl-3 text-left text-sm text-foreground outline-none transition-colors hover:bg-sel focus-visible:bg-sel disabled:pointer-events-none disabled:opacity-50",
                    isSelected && "bg-sel font-medium",
                    itemClassName
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  {isSelected && (
                    <CheckIcon aria-hidden className="absolute right-3 h-4 w-4 shrink-0 text-foreground" />
                  )}
                </button>
              );
            })}
          </div>
        </BottomSheet>
      </>
    );
  }

  return (
    <Select
      value={unset ? "" : toRadixValue(value)}
      disabled={disabled}
      open={open}
      onOpenChange={setOpen}
      onValueChange={(next) => onValueChange(fromRadixValue(next))}
    >
      <SelectTrigger className={className} aria-label={ariaLabel}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent className={contentClassName} open={open}>
        {options.map((option, idx) => (
          <SelectItem
            key={`${option.value}:${idx}`}
            value={toRadixValue(option.value)}
            disabled={option.disabled}
            className={itemClassName}
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function optionText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(optionText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return optionText(node.props.children);
  }
  return "";
}

function findNextTypeaheadMatch<T>(
  items: ReadonlyArray<{ item: T; text: string }>,
  search: string,
  current: T | undefined
): T | undefined {
  const isRepeated = search.length > 1 && Array.from(search).every((ch) => ch === search[0]);
  const needle = (isRepeated ? search[0]! : search).toLowerCase();
  const currentIndex = current !== undefined ? items.findIndex((entry) => entry.item === current) : -1;
  const startIndex = Math.max(currentIndex, 0);
  let wrapped = items.map((_, idx) => items[(startIndex + idx) % items.length]!);
  if (needle.length === 1 && current !== undefined) {
    wrapped = wrapped.filter((entry) => entry.item !== current);
  }
  const match = wrapped.find((entry) => entry.text.trim().toLowerCase().startsWith(needle));
  return match && match.item !== current ? match.item : undefined;
}

function toRadixValue(value: string): string {
  return value === "" ? EMPTY_VALUE : value;
}

function fromRadixValue(value: string): string {
  return value === EMPTY_VALUE ? "" : value;
}

export {
  SimpleSelect
};

export type { SimpleSelectOption };

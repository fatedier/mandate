import * as React from "react";
import { Command } from "cmdk";
import { CheckIcon, ChevronDownIcon, X } from "lucide-react";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cn } from "@/lib/utils";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "./bottom-sheet";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

export type SearchSelectOption = {
  value: string;
  /** Matched against what the reader types, so it is text. */
  label: string;
};

/** cmdk keys its items by a non-empty value; the any-option's is "". */
const ANY = "__mandate_search_any__";
const itemValue = (value: string) => (value === "" ? ANY : value);

/**
 * A select whose list a reader can narrow by typing: for a list too long to
 * scan (every model the log has). Opened, a search box sits over the list;
 * what is typed keeps the options whose name holds it, in any case, and marks
 * it. ↑↓ move, Enter picks, Escape closes. The option whose value is "" (Any
 * …) is the choice of none: it is listed while nothing is typed.
 *
 * The keyboard and the listbox are cmdk's; the surface is the app's popover.
 */
export function SearchSelect({
  value,
  options,
  searchPlaceholder,
  placeholder,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  footer,
  className,
  contentClassName,
  itemClassName,
  "aria-label": ariaLabel,
  onValueChange
}: {
  value: string;
  options: ReadonlyArray<SearchSelectOption>;
  searchPlaceholder: string;
  placeholder?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  footer?: React.ReactNode;
  className?: string;
  contentClassName?: string;
  itemClassName?: string;
  "aria-label": string;
  onValueChange: (value: string) => void;
}) {
  const isMobile = useIsMobile();
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    controlledOnOpenChange?.(next);
  };
  const [query, setQuery] = React.useState("");
  const chosen = options.find((option) => option.value === value) ?? options.find((option) => option.value === "");
  const tokens = queryTokens(query);
  const shown = tokens.length > 0
    ? options.filter((option) => option.value !== "" && matchesTokens(option.label, tokens))
    : options;
  // The highlighted option: the chosen one as the list opens, else the first
  // option, then the first match as the search changes, so Enter takes what
  // the reader is looking at.
  const defaultHighlight = (v: string) =>
    itemValue(options.some((option) => option.value === v) ? v : (options[0]?.value ?? v));
  const [highlight, setHighlight] = React.useState(() => defaultHighlight(value));
  const effectiveHighlight = shown.some((option) => itemValue(option.value) === highlight)
    ? highlight
    : itemValue(shown.some((option) => option.value === value) ? value : (shown[0]?.value ?? value));

  const openChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setQuery("");
      setHighlight(defaultHighlight(value));
    }
  };
  const search = (next: string) => {
    setQuery(next);
    const nextTokens = queryTokens(next);
    const first = nextTokens.length > 0
      ? options.find((option) => option.value !== "" && matchesTokens(option.label, nextTokens))
      : options[0];
    if (first) setHighlight(itemValue(first.value));
  };
  const pick = (option: SearchSelectOption) => {
    setOpen(false);
    onValueChange(option.value);
  };
  // An input method cancels what it is composing with Escape: that
  // Escape is the input method's, not a request to close.
  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) event.preventDefault();
  };

  const triggerClassName = cn(
    "hit relative flex h-9 min-w-0 items-center justify-between gap-2 rounded-[7px] border border-field-border bg-field-bg px-3 text-[13.5px] text-foreground shadow-field outline-none transition-[border-color,box-shadow,background-color] duration-150 hover:border-field-border-hover focus:border-ring focus:ring-[3px] focus:ring-ring/20",
    className
  );
  const triggerContent = (
    <>
      <span className={cn("min-w-0 truncate", !chosen && placeholder && "text-faint")}>
        {chosen?.label ?? placeholder ?? ""}
      </span>
      <ChevronDownIcon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
    </>
  );

  const command = (
    <Command
      shouldFilter={false}
      loop
      label={ariaLabel}
      value={effectiveHighlight}
      onValueChange={setHighlight}
      className="flex min-h-0 flex-1 flex-col"
    >
      <Command.Input
        value={query}
        onValueChange={search}
        placeholder={searchPlaceholder}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className={cn(
          "w-full shrink-0 border-b border-border-soft bg-transparent text-sm text-foreground outline-none placeholder:text-chrome",
          isMobile ? "h-11 px-2" : "h-9 px-3"
        )}
      />
      <Command.List
        className={cn(
          "min-h-0 flex-1 overflow-y-auto",
          isMobile ? "py-1.5" : "max-h-72 p-1"
        )}
      >
        <Command.Empty className="px-2 py-2.5 text-xs text-faint">No match</Command.Empty>
        {shown.map((option) => (
          <Command.Item
            key={itemValue(option.value)}
            value={itemValue(option.value)}
            onSelect={() => pick(option)}
            data-chosen={option.value === chosen?.value ? "" : undefined}
            className={cn(
              "relative flex cursor-default select-none items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-none pointer-coarse:min-h-11 data-[selected=true]:bg-sel",
              itemClassName
            )}
          >
            <span className="min-w-0 truncate">{marked(option.label, tokens)}</span>
            {option.value === chosen?.value && (
              <CheckIcon aria-hidden className="absolute right-2 h-4 w-4" />
            )}
          </Command.Item>
        ))}
      </Command.List>
    </Command>
  );

  // On phones, render as a content-fitted BottomSheet (capped at 70dvh) so the
  // list never flips top/bottom when the soft keyboard opens, stays compact
  // for short option lists, and avoids auto-focusing the search input on open.
  if (isMobile) {
    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => openChange(!open)}
          className={triggerClassName}
        >
          {triggerContent}
        </button>
        <BottomSheet
          open={open}
          onOpenChange={openChange}
          onEscapeKeyDown={handleEscapeKeyDown}
          slot="search-select-sheet"
          fitContent
          returnFocus={() => triggerRef.current}
          bodyClassName="flex flex-col overflow-hidden p-0"
          header={
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-soft pl-4 pr-1.5">
              <BottomSheetTitle className="truncate text-xs font-medium text-foreground">{ariaLabel}</BottomSheetTitle>
              <BottomSheetClose
                aria-label="Close"
                className="flex size-11 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <X className="size-5" aria-hidden />
              </BottomSheetClose>
            </div>
          }
        >
          <div className="flex min-h-0 flex-1 flex-col px-2">
            {command}
          </div>
          {footer ? <div className="shrink-0 border-t border-border-soft bg-sidebar px-4 py-2.5">{footer}</div> : null}
        </BottomSheet>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={openChange}>
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={ariaLabel}
          className={triggerClassName}
        >
          {triggerContent}
        </button>
      </PopoverTrigger>
      <PopoverContent
        collisionPadding={8}
        className={cn(
          "flex max-h-[var(--radix-popover-content-available-height)] w-[min(22rem,calc(100vw-2rem))] flex-col overflow-hidden p-0",
          contentClassName
        )}
        onEscapeKeyDown={handleEscapeKeyDown}
      >
        {command}
        {footer ? <div className="shrink-0 border-t border-border-soft bg-sidebar px-2.5 py-1.5">{footer}</div> : null}
      </PopoverContent>
    </Popover>
  );
}

function queryTokens(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  return trimmed ? trimmed.split(/\s+/) : [];
}

function matchesTokens(label: string, tokens: readonly string[]): boolean {
  const lower = label.toLowerCase();
  return tokens.every((token) => lower.includes(token));
}

/** The label with each matched token's first occurrence set apart. */
function marked(label: string, tokens: readonly string[]): React.ReactNode {
  if (tokens.length === 0) return label;
  const lower = label.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    const at = lower.indexOf(token);
    if (at >= 0) ranges.push([at, at + token.length]);
  }
  if (ranges.length === 0) return label;
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parts.push(label.slice(cursor, start));
    parts.push(
      <mark key={start} className="bg-transparent font-semibold text-foreground">
        {label.slice(start, end)}
      </mark>
    );
    cursor = end;
  }
  if (cursor < label.length) parts.push(label.slice(cursor));
  return <>{parts}</>;
}

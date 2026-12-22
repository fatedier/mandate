import {
  forwardRef,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from "react";
import { ArrowDown, Check, ClipboardPaste, Copy, ImagePlus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { LoupeSlice } from "@/hooks/terminal/terminal-smart-selection";
import type { SelectionHandleGeometry, SelectionHandleKind } from "./terminal-helpers";

interface TerminalShellProps {
  isMobile: boolean;
  firstPaintReady: boolean;
  scrolledBack: boolean;
  hasSelection: boolean;
  /** True when the custom touch Paste bar is available for this terminal. */
  customPasteEnabled?: boolean;
  /** True when showing a paste-only popover from a blank-space touch long-press. */
  pasteOnly?: boolean;
  /** True when the Paste action should appear in the floating bar. */
  showPaste?: boolean;
  /** True while image files are being dragged over the terminal viewport. */
  dragOverImage?: boolean;
  nextExpandLabel: string | null;
  keysVisible: boolean;
  selectionHandles: SelectionHandleGeometry | null;
  /** Where the floating selection toolbar sits, by the selection; null while
   *  none of it is in sight or a pointer is making it (measured there, unseen). */
  copyPlace: { left: number; top: number } | null;
  selectionBarRef: RefObject<HTMLDivElement | null>;
  copyButtonRef: RefObject<HTMLButtonElement | null>;
  loupeRef: RefObject<HTMLDivElement | null>;
  loupeSlice: LoupeSlice | null;
  /** Where the Copy button stood when it copied, for a moment after: it says
   *  Copied there. Null otherwise, and while text is selected again. */
  copiedPlace: { left: number; top: number } | null;
  terminalShellStyle: React.CSSProperties | undefined;
  terminalViewportRef: RefObject<HTMLDivElement | null>;
  terminalContainerRef: RefObject<HTMLDivElement | null>;
  onScrollToBottom: () => void;
  onExpandSelection: () => void;
  onCopySelection: () => void;
  onPasteFromClipboard?: () => void;
  onPasteCapture?: (event: ReactClipboardEvent<HTMLDivElement>) => void;
  onDragEnter?: (event: ReactDragEvent<HTMLDivElement>) => void;
  onDragOver?: (event: ReactDragEvent<HTMLDivElement>) => void;
  onDragLeave?: (event: ReactDragEvent<HTMLDivElement>) => void;
  onDrop?: (event: ReactDragEvent<HTMLDivElement>) => void;
  onBeginSelectionHandleDrag: (
    kind: SelectionHandleKind,
    event: ReactPointerEvent<HTMLButtonElement>
  ) => void;
}

/** The non-scrolling shell that wraps the xterm viewport, plus the floating
 *  overlay buttons (scroll-to-bottom; copy, by the selection) and the mobile
 *  selection-handle pucks. Padding lives on the viewport child so xterm's
 *  FitAddon can read the parent's width cleanly. */
export const TerminalShell = forwardRef<HTMLDivElement, TerminalShellProps>(function TerminalShell(
  {
    isMobile,
    firstPaintReady,
    scrolledBack,
    hasSelection,
    customPasteEnabled = false,
    pasteOnly = false,
    showPaste = false,
    dragOverImage = false,
    nextExpandLabel,
    keysVisible,
    selectionHandles,
    copyPlace,
    selectionBarRef,
    copyButtonRef,
    loupeRef,
    loupeSlice,
    copiedPlace,
    terminalShellStyle,
    terminalViewportRef,
    terminalContainerRef,
    onScrollToBottom,
    onExpandSelection,
    onCopySelection,
    onPasteFromClipboard,
    onPasteCapture,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
    onBeginSelectionHandleDrag
  },
  ref
) {
  // The Copied mark is wider than the Copy button whose place it takes: it
  // is kept inside the terminal as it is now (a key bar shown since takes
  // its foot), measured before it is painted: again when either changes.
  const copiedRef = useRef<HTMLSpanElement | null>(null);
  const [copiedFit, setCopiedFit] = useState<{ of: { left: number; top: number }; left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const mark = copiedRef.current;
    const box = mark?.offsetParent;
    if (!mark || !(box instanceof HTMLElement) || !copiedPlace) return;
    const left = Math.max(0, Math.min(copiedPlace.left, box.clientWidth - mark.offsetWidth));
    const top = Math.max(0, Math.min(copiedPlace.top, box.clientHeight - mark.offsetHeight));
    setCopiedFit((prev) => (prev && prev.of === copiedPlace && prev.left === left && prev.top === top ? prev : { of: copiedPlace, left, top }));
  }, [copiedPlace, keysVisible]);
  const copiedAt = copiedPlace && copiedFit?.of === copiedPlace ? copiedFit : copiedPlace;
  return (
    <div
      ref={ref}
      data-custom-paste={customPasteEnabled ? "true" : undefined}
      onPasteCapture={onPasteCapture}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={cn(
        "relative flex-1 min-h-0 bg-terminal-bg select-none",
        customPasteEnabled && "[-webkit-touch-callout:none]"
      )}
      style={terminalShellStyle}
    >
      <div
        ref={terminalViewportRef}
        className={cn(
          "absolute inset-0",
          isMobile ? "px-2 py-1 overflow-auto overscroll-contain" : "px-4 py-2 overflow-hidden"
        )}
      >
        {/* xterm renders into this inner div. FitAddon reads its parent's
            getComputedStyle width to size the grid; if we put padding on
            the same div terminal.open() attaches to, FitAddon doesn't
            subtract that padding and xterm overflows. Keeping padding on
            the outer wrapper and the FitAddon container flush works. */}
        <div
          ref={terminalContainerRef}
          className={cn("h-full w-full", !firstPaintReady && "opacity-0")}
        />
      </div>
      {!firstPaintReady && (
        <div className="absolute inset-0 z-30 bg-terminal-bg pointer-events-none" />
      )}
      {dragOverImage && (
        <div
          data-slot="terminal-image-drop-overlay"
          className="pointer-events-none absolute inset-2 z-40 flex flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed border-primary bg-terminal-bg/85 text-foreground"
        >
          <ImagePlus className="h-6 w-6 text-primary-soft" aria-hidden />
          <span className="text-xs font-medium">Drop image to paste path</span>
        </div>
      )}
      {scrolledBack && (
        <Button
          variant="outline"
          size="icon"
          className={cn(
            "absolute left-1/2 z-20 h-9 w-9 -translate-x-1/2 rounded-full shadow-md bg-panel",
            // Above the key bar: 83px tall, 107px with touch-sized keys.
            isMobile && keysVisible ? "bottom-20 pointer-coarse:bottom-28" : "bottom-6"
          )}
          aria-label="Scroll to bottom"
          onClick={onScrollToBottom}
        >
          <ArrowDown className="h-4 w-4" />
        </Button>
      )}
      {(hasSelection || pasteOnly) && (
        <div
          ref={selectionBarRef}
          data-slot="terminal-selection-bar"
          className="absolute z-20 inline-flex items-center rounded-sm shadow-md [&>button]:rounded-none [&>button:first-child]:rounded-l-sm [&>button:last-child]:rounded-r-sm [&>button+button]:border-l-0"
          style={copyPlace ? { left: copyPlace.left, top: copyPlace.top } : { left: 0, top: 0, visibility: "hidden" }}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onTouchStart={(event) => event.stopPropagation()}
        >
          {!pasteOnly && nextExpandLabel ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="bg-panel transition-colors"
              aria-label={`Expand selection to ${nextExpandLabel}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onExpandSelection}
            >
              <Plus className="h-4 w-4" aria-hidden />
              {nextExpandLabel}
            </Button>
          ) : null}
          {!pasteOnly ? (
            <Button
              ref={copyButtonRef}
              type="button"
              variant="outline"
              size="sm"
              // Its colours ease, never its place: it shows where it sits.
              className="bg-panel transition-colors"
              aria-label="Copy selection"
              onClick={onCopySelection}
            >
              <Copy className="h-4 w-4" aria-hidden />
              Copy
            </Button>
          ) : null}
          {showPaste && onPasteFromClipboard ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="bg-panel transition-colors"
              aria-label="Paste from clipboard"
              onMouseDown={(event) => event.preventDefault()}
              onClick={onPasteFromClipboard}
            >
              <ClipboardPaste className="h-4 w-4" aria-hidden />
              Paste
            </Button>
          ) : null}
        </div>
      )}
      {isMobile && (
        <div
          ref={loupeRef}
          data-slot="terminal-selection-loupe"
          aria-hidden
          className={cn(
            "pointer-events-none absolute left-0 top-0 z-50 h-10 w-[196px] overflow-hidden rounded-full border border-border bg-panel shadow-lg will-change-transform [contain:layout_paint_style]",
            !loupeSlice && "hidden"
          )}
        >
          <div
            className="relative flex h-full w-full items-center overflow-hidden"
            style={{
              maskImage: "linear-gradient(90deg, transparent 0%, #000 14%, #000 86%, transparent 100%)",
              WebkitMaskImage: "linear-gradient(90deg, transparent 0%, #000 14%, #000 86%, transparent 100%)"
            }}
          >
            <div className="absolute left-1/2 top-1/2 font-mono text-[17px] leading-none whitespace-pre text-foreground -translate-y-1/2">
              <span className="absolute right-[1px] top-1/2 inline-flex -translate-y-1/2 items-center whitespace-pre">
                {loupeSlice?.before.map((run, idx) =>
                  run.selected ? (
                    <span key={idx} className="rounded-[2px] bg-primary/25 py-0.5 text-foreground">
                      {run.text}
                    </span>
                  ) : (
                    <span key={idx}>{run.text}</span>
                  )
                )}
              </span>
              <span className="absolute left-[1px] top-1/2 inline-flex -translate-y-1/2 items-center whitespace-pre">
                {loupeSlice?.after.map((run, idx) =>
                  run.selected ? (
                    <span key={idx} className="rounded-[2px] bg-primary/25 py-0.5 text-foreground">
                      {run.text}
                    </span>
                  ) : (
                    <span key={idx}>{run.text}</span>
                  )
                )}
              </span>
            </div>
            <span className="absolute bottom-1.5 left-1/2 top-1.5 z-10 w-0.5 -translate-x-1/2 rounded-full bg-primary shadow-sm" />
          </div>
        </div>
      )}
      {/* The Copy button's own confirmation, as the app's other copy buttons
          give theirs: in its place, not a notice over the page. It takes no
          clicks: a click or a drag there goes to the terminal. A screen
          reader hears it from the status below, there before the copy. */}
      {!hasSelection && !pasteOnly && copiedAt && (
        // The look's classes on the Button, merged with its own there (a
        // child's are only appended, and lose to the outline's transparency).
        // It shows where it sits, never sliding there (the Button eases all).
        <Button asChild variant="outline" size="sm" className="pointer-events-none absolute z-20 shadow-md bg-panel transition-none animate-in fade-in-0 duration-150">
          <span ref={copiedRef} data-slot="terminal-copied" aria-hidden style={{ left: copiedAt.left, top: copiedAt.top }}>
            <Check className="h-4 w-4 text-phase-done" aria-hidden />
            Copied
          </span>
        </Button>
      )}
      <span data-slot="terminal-copy-status" role="status" className="sr-only">{copiedPlace ? "Copied" : ""}</span>
      {isMobile && selectionHandles?.start.visible && (
        <button
          type="button"
          aria-label="Drag selection start"
          className="absolute z-50 h-11 w-11 -translate-x-1/2 -translate-y-0.5 touch-none rounded-full bg-transparent p-0 transition-transform active:scale-95"
          style={{ left: selectionHandles.start.left, top: selectionHandles.start.top }}
          onPointerDown={(event) => onBeginSelectionHandleDrag("start", event)}
          onContextMenu={(event) => event.preventDefault()}
        >
          <span className="absolute left-1/2 top-2 h-[18px] w-3 -translate-x-1/2 rounded-full bg-primary/90 shadow-[0_2px_10px_rgba(0,0,0,0.32)] ring-1 ring-terminal-bg/80" />
        </button>
      )}
      {isMobile && selectionHandles?.end.visible && (
        <button
          type="button"
          aria-label="Drag selection end"
          className="absolute z-50 h-11 w-11 -translate-x-1/2 -translate-y-0.5 touch-none rounded-full bg-transparent p-0 transition-transform active:scale-95"
          style={{ left: selectionHandles.end.left, top: selectionHandles.end.top }}
          onPointerDown={(event) => onBeginSelectionHandleDrag("end", event)}
          onContextMenu={(event) => event.preventDefault()}
        >
          <span className="absolute left-1/2 top-2 h-[18px] w-3 -translate-x-1/2 rounded-full bg-primary/90 shadow-[0_2px_10px_rgba(0,0,0,0.32)] ring-1 ring-terminal-bg/80" />
        </button>
      )}
    </div>
  );
});

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type ReactNode
} from "react";
import type { Terminal } from "@xterm/xterm";
import { toast } from "sonner";
import { TERMINAL_IMAGE_MAX_BYTES, type TerminalImageResponse, type TerminalRestoreHintDto } from "@shared/api/sessions";
import { api } from "@/lib/api-paths";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { canReadClipboardText, readTextFromClipboard } from "@/lib/clipboard";
import { useTerminalSession } from "@/hooks/useTerminalSession";
import { useTerminalGeometry } from "@/hooks/useTerminalGeometry";
import { useVisualViewport } from "@/hooks/useVisualViewport";
import { StateMessage } from "@/components/ViewState";
import { MobileInputBar } from "./MobileInputBar";
import { useMobileTerminalModifiers } from "./useMobileTerminalModifiers";
import { useTerminalMobileKeyboardLayout } from "./useTerminalMobileKeyboardLayout";
import { useSelectionPlacement } from "./useSelectionPlacement";
import { createPortal } from "react-dom";
import { TerminalControls, TerminalHeader, type TerminalControlProps, type TerminalHeaderProps } from "./TerminalHeader";
import { useTerminalControlsSlot } from "./terminal-controls-slot-context";
import { TerminalShell } from "./TerminalShell";
import { TerminalRestoreHintBar } from "./TerminalRestoreHintBar";
import { useSyncTerminalFitLease, useTerminalFitLease } from "./useTerminalFitLease";

type TerminalPane = NonNullable<Parameters<typeof useTerminalSession>[0]>;

/** How long the Copy button says Copied in its place, as the app's other copy buttons do. */
const COPIED_MS = 1500;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|heic|heif|bmp|tiff?)$/i;
const SAFE_UNQUOTED_PATH_RE = /^[A-Za-z0-9_./:@+-]+$/;

function formatTerminalImagePath(filePath: string): string {
  if (SAFE_UNQUOTED_PATH_RE.test(filePath)) return filePath;
  return `'${filePath.replace(/'/g, "'\\''")}'`;
}

function isLikelyImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  return !file.type && IMAGE_EXT_RE.test(file.name);
}

function extractClipboardImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.items && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file && isLikelyImageFile(file)) files.push(file);
    }
    if (files.length > 0) return files;
  }
  for (const file of Array.from(data.files ?? [])) {
    if (isLikelyImageFile(file)) files.push(file);
  }
  return files;
}

function dataTransferHasFiles(data: DataTransfer | null): boolean {
  if (!data) return false;
  return Array.from(data.types ?? []).includes("Files");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { window.setTimeout(resolve, ms); });
}

function isSelectionNearCursor(terminal: Terminal | null): boolean {
  if (!terminal) return false;
  const pos = terminal.getSelectionPosition();
  const buffer = terminal.buffer?.active;
  if (!pos || !buffer) return false;
  const cursorRow = buffer.baseY + buffer.cursorY;
  return pos.start.y <= cursorRow + 1 && pos.end.y >= cursorRow - 1;
}

/** In place of the terminal when its pane is gone, or its id now names
 *  another pane. */
export function TerminalClosedNotice() {
  return (
    <div data-slot="terminal-closed" className="border-b border-border-soft bg-panel px-4 py-3">
      <StateMessage title="This terminal has closed." />
    </div>
  );
}

interface LiveTerminalProps {
  pane: TerminalPane;
  windowZoomed: boolean;
  /** The pid the pane is known by; a socket refused for it shows the notice. */
  expectPid?: number | null;
  header: Pick<TerminalHeaderProps, "titleText" | "path" | "switcher"> & {
    /** Pin or Unpin, in the controls' ⋯ in a tab row. */
    pin?: { pinned: boolean; onToggle: () => void };
  };
  /** Laid over the terminal (the worker route's switcher sheet). */
  children?: ReactNode;
  /** False while it is kept hidden behind another tab: its controls stay
   *  out of the row. */
  shown?: boolean;
  /** Bumped after paused pane metadata polling resumes; lets an unfitted
   *  terminal request an authoritative repaint once resized to fresh bounds. */
  refreshEpoch?: number;
  /** Optional passive recovery hint from a recent tmux restore. */
  restoreHint?: TerminalRestoreHintDto | null;
  onDismissRestoreHint?: () => void;
}

/** A pane's live terminal with its header: the worker route, the Terminals
 *  page and the personal agent's panel all show this one. Under a tab row
 *  that names it (TerminalControlsSlotProvider) it has no header: its
 *  controls go to the row, `path` first in their ⋯. On a phone it owns
 *  the screen: the input bar, the keyboard lift and the selection handles.
 *  Another pane (or pid) is a new terminal: a closed one took its xterm's
 *  container away, and the session must start in a fresh one. */
export function LiveTerminal(props: LiveTerminalProps) {
  return <PaneTerminal key={`${props.pane.paneId ?? ""}:${props.expectPid ?? ""}`} {...props} />;
}

function PaneTerminal({
  pane,
  windowZoomed,
  expectPid = null,
  header,
  children,
  shown = true,
  refreshEpoch = 0,
  restoreHint = null,
  onDismissRestoreHint
}: LiveTerminalProps) {
  const isMobile = useIsMobile();
  const isCoarsePointer = useMediaQuery("(pointer: coarse)");
  const canPaste = (isMobile || isCoarsePointer) && canReadClipboardText();
  const { keyboardOffset, keyboardHeight } = useVisualViewport(isMobile && shown);
  const keyboardOpen = isMobile && keyboardHeight > 50;
  const keyboardLift = isMobile && keyboardOffset > 50 ? keyboardOffset : 0;
  const terminalShellRef = useRef<HTMLDivElement | null>(null);
  const terminalViewportRef = useRef<HTMLDivElement | null>(null);
  const mobileInputBarRef = useRef<HTMLDivElement | null>(null);
  const selectionBarRef = useRef<HTMLDivElement | null>(null);
  const copyButtonRef = useRef<HTMLButtonElement | null>(null);
  const loupeRef = useRef<HTMLDivElement | null>(null);
  const {
    ctrlState: mobileCtrlState,
    altState: mobileAltState,
    shiftState: mobileShiftState,
    clear: clearMobileModifiers,
    consumeOneshot: consumeMobileOneshotModifiers,
    toggleCtrl: toggleMobileCtrl,
    toggleAlt: toggleMobileAlt,
    toggleShift: toggleMobileShift,
    transformInput: transformMobileInput
  } = useMobileTerminalModifiers();

  const lease = useTerminalFitLease({ pane, isMobile, shown });
  const { storedDisplay, auto, fitBrowser, fitWidth, sizedPane } = lease;

  // Kept hidden behind another tab (kept-terminals.ts), a terminal leaves
  // browser-resize events and the phone's keyboard to the one shown, and asks
  // for no fit on reconnect so it cannot steal the shown terminal's window. It
  // keeps any fit lease it already holds so switching tabs/pages and returning
  // hits the server's no-op `kept` path with zero tmux reflow.
  const session = useTerminalSession(pane, {
    transformInput: transformMobileInput,
    initialFitBrowser: fitBrowser,
    fitWidth,
    requestWebFit: fitBrowser && shown,
    requestAuto: auto,
    shown,
    allowBlankPaste: canPaste,
    onActivity: lease.onActivity,
    onControl: lease.onControl,
    expectPid
  });
  const [keysVisible, setKeysVisible] = useState(false);
  const terminalContainerRef = session.containerRef;
  const scrollTerminalToBottom = session.scrollToBottom;
  const {
    terminalLift,
    stableTerminalHeight,
    lockTerminalHeightForKeyboard
  } = useTerminalMobileKeyboardLayout({
    isMobile,
    keysVisible,
    keyboardOpen,
    keyboardHeight,
    keyboardLift,
    fitBrowser,
    terminalShellRef,
    terminalViewportRef,
    mobileInputBarRef,
    terminalContainerRef,
    terminalRef: session.terminalRef,
    scrolledBack: session.scrolledBack,
    hasSelection: session.hasSelection,
    scrollToBottom: scrollTerminalToBottom,
    active: shown
  });

  const sendFit = session.sendFit;
  const sendFitHere = useCallback((next: Parameters<typeof sendFit>[0]) => sendFit(next, { auto }), [sendFit, auto]);
  const { geometry } = useTerminalGeometry({
    pane: sizedPane,
    fitWidth,
    fitBrowser,
    freeze: fitBrowser && !shown,
    mobileKeyboardOpen: keyboardOpen,
    containerRef: session.containerRef,
    terminalRef: session.terminalRef,
    fitAddonRef: session.fitAddonRef,
    onResize: shown ? (fitBrowser ? sendFitHere : session.sendResize) : undefined
  });
  useSyncTerminalFitLease(lease, { shown, sendFit, noteUse: session.noteUse, geometry });

  // When an unfitted terminal (Pane's size) resumes after paused pane polling,
  // tmux may have resized and streamed cursor-positioned output against xterm's
  // stale grid. After useTerminalGeometry above applies the fresh pane size,
  // request an authoritative repaint from the server.
  const refreshEpochBefore = useRef(refreshEpoch);
  const sendRefresh = session.sendRefresh;
  useEffect(() => {
    if (refreshEpoch === refreshEpochBefore.current) return;
    if (!shown) return;
    refreshEpochBefore.current = refreshEpoch;
    if (!fitBrowser) sendRefresh();
  }, [refreshEpoch, shown, fitBrowser, sendRefresh]);

  // Track cursor and selection row changes (including full-scrollback trimming,
  // where xterm shifts selection coordinates without emitting onSelectionChange)
  // so Paste eligibility stays accurate while a selection toolbar is open.
  const [, setPasteEligibilityTick] = useState(0);
  useEffect(() => {
    if (!canPaste || !session.hasSelection) return;
    const terminal = session.terminalRef.current;
    if (!terminal) return;
    let lastNear = isSelectionNearCursor(terminal);
    const syncNear = () => {
      const nextNear = isSelectionNearCursor(terminal);
      if (nextNear === lastNear) return;
      lastNear = nextNear;
      setPasteEligibilityTick((n) => n + 1);
    };
    const onCursor = terminal.onCursorMove(syncNear);
    const onWrite = terminal.onWriteParsed(syncNear);
    const onScroll = terminal.onScroll(syncNear);
    const onBuffer = terminal.buffer.onBufferChange(syncNear);
    return () => {
      onCursor.dispose();
      onWrite.dispose();
      onScroll.dispose();
      onBuffer.dispose();
    };
  }, [canPaste, session.hasSelection, session.selectionPosition, session.terminalRef]);

  const pasteOnly = canPaste && !session.hasSelection && session.pasteAnchor !== null;
  const showPaste = canPaste && (
    pasteOnly ||
    (session.hasSelection && isSelectionNearCursor(session.terminalRef.current))
  );

  // Dismiss a blank-space Paste popover when tapping anywhere outside the bar.
  const clearPasteAnchor = session.clearPasteAnchor;
  useEffect(() => {
    if (!pasteOnly) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && selectionBarRef.current?.contains(event.target)) return;
      clearPasteAnchor();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [pasteOnly, clearPasteAnchor]);

  const { selectionHandles, copyPlace, loupeSlice, beginSelectionHandleDrag } = useSelectionPlacement({
    isMobile,
    terminalRef: session.terminalRef,
    selectionPosition: session.selectionPosition,
    hasSelection: session.hasSelection,
    pasteAnchor: pasteOnly ? session.pasteAnchor : null,
    terminalShellRef,
    terminalViewportRef,
    terminalContainerRef,
    selectionBarRef,
    loupeRef,
    mobileInputBarRef,
    layout: {
      fitBrowser,
      fitWidth,
      keyboardOpen,
      keysVisible,
      lift: terminalLift,
      nextExpandLabel: session.nextExpandLabel,
      showPaste
    }
  });

  const terminalShellStyle = {
    ...(lockTerminalHeightForKeyboard
      ? {
          flex: `0 0 ${stableTerminalHeight}px`,
          height: `${stableTerminalHeight}px`,
          minHeight: `${stableTerminalHeight}px`
        }
      : {}),
    ...(terminalLift > 0 ? { transform: `translateY(-${terminalLift}px)` } : {})
  };

  const controlsSlot = useTerminalControlsSlot();
  // Copied, the Copy button says so in its place for a moment. Text selected
  // again takes the place back at once.
  const [copiedPlace, setCopiedPlace] = useState<{ left: number; top: number } | null>(null);
  const copiedTimer = useRef<number | null>(null);
  if (copiedPlace && (session.hasSelection || pasteOnly)) setCopiedPlace(null);
  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
  }, []);
  const handleExpandSelection = () => {
    session.expandSelection();
    if (!isMobile) session.focusTerminal();
  };
  const copyButtonPlaceNow = (): { left: number; top: number } | null => {
    const button = copyButtonRef.current;
    const shell = terminalShellRef.current;
    if (!button || !shell) return copyPlace;
    const buttonRect = button.getBoundingClientRect();
    const shellRect = shell.getBoundingClientRect();
    if (buttonRect.width === 0 && buttonRect.height === 0) return copyPlace;
    return {
      left: buttonRect.left - shellRect.left,
      top: buttonRect.top - shellRect.top
    };
  };
  const handleCopySelection = async () => {
    const place = copyButtonPlaceNow();
    const text = await session.copySelection({ restoreFocus: !isMobile });
    if (!text) {
      toast.error("Couldn't copy — clipboard permission denied?");
      return;
    }
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    setCopiedPlace(place);
    copiedTimer.current = window.setTimeout(() => {
      copiedTimer.current = null;
      setCopiedPlace(null);
    }, COPIED_MS);
  };
  const handlePasteFromClipboard = async () => {
    const result = await readTextFromClipboard();
    if (result.status === "empty") {
      toast("Clipboard is empty.");
      session.clearPasteAnchor();
      return;
    }
    if (result.status !== "ok") {
      toast.error("Couldn't read clipboard — browser blocked paste?");
      return;
    }
    clearMobileModifiers();
    if (!session.pasteText(result.text)) {
      toast.error("Terminal is not connected.");
    }
  };

  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const uploadingRef = useRef(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const dragDepthRef = useRef(0);
  const [dragOverImage, setDragOverImage] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setDragOverImage(false);
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("blur", clearDrag);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("blur", clearDrag);
    };
  }, []);

  const uploadAndPasteImages = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    if (session.status !== "connected") {
      toast.error("Terminal is not connected.");
      return;
    }
    if (uploadingRef.current) return;
    uploadingRef.current = true;
    setUploadingImage(true);
    try {
      const paths: string[] = [];
      for (const file of files) {
        if (file.size === 0) {
          toast.error("Image is empty.");
          continue;
        }
        if (file.size > TERMINAL_IMAGE_MAX_BYTES) {
          toast.error(`Image exceeds ${Math.round(TERMINAL_IMAGE_MAX_BYTES / (1024 * 1024))} MB limit.`);
          continue;
        }
        try {
          const res = await fetch(api.terminalImages, {
            method: "POST",
            headers: { "content-type": file.type || "application/octet-stream" },
            body: file
          });
          const payload = await res.json().catch(() => null) as TerminalImageResponse | null;
          if (!mountedRef.current) return;
          if (!res.ok || !payload || "error" in payload) {
            toast.error((payload && "error" in payload && payload.error) || "Couldn't upload image.");
            continue;
          }
          paths.push(payload.path);
        } catch {
          if (!mountedRef.current) return;
          toast.error("Couldn't upload image.");
        }
      }
      if (!mountedRef.current || paths.length === 0) return;
      clearMobileModifiers();
      for (let i = 0; i < paths.length; i += 1) {
        if (!mountedRef.current) return;
        if (i > 0) {
          await sleep(80);
          if (!mountedRef.current) return;
          session.sendInput(" ");
          await sleep(20);
          if (!mountedRef.current) return;
        }
        if (!session.pasteText(formatTerminalImagePath(paths[i]!))) {
          toast.error("Terminal is not connected.");
          break;
        }
      }
      if (!isMobile) session.focusTerminal();
    } finally {
      uploadingRef.current = false;
      if (mountedRef.current) setUploadingImage(false);
    }
  }, [clearMobileModifiers, isMobile, session]);

  const handleInsertImageClick = useCallback(() => {
    if (session.status !== "connected" || uploadingRef.current) return;
    imageInputRef.current?.click();
  }, [session.status]);

  const handleImageInputChange = useCallback((event: ReactChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (picked.length === 0) return;
    void uploadAndPasteImages(picked);
  }, [uploadAndPasteImages]);

  const handleTerminalPasteCapture = useCallback((event: ReactClipboardEvent<HTMLDivElement>) => {
    const imageFiles = extractClipboardImageFiles(event.clipboardData);
    if (imageFiles.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    void uploadAndPasteImages(imageFiles);
  }, [uploadAndPasteImages]);

  const handleTerminalDragEnter = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOverImage(true);
  }, []);

  const handleTerminalDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (!dragOverImage) setDragOverImage(true);
  }, [dragOverImage]);

  const handleTerminalDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOverImage(false);
  }, []);

  const handleTerminalDrop = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setDragOverImage(false);
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    const images = dropped.filter(isLikelyImageFile);
    if (images.length === 0) {
      toast("Only image files can be inserted.");
      return;
    }
    void uploadAndPasteImages(images);
  }, [uploadAndPasteImages]);

  // On a desktop Show keys or Hide keys leaves the terminal focused once the
  // ⋯ menu has closed (it gives the focus back to its own button otherwise).
  // A phone keeps its keyboard closed.
  const refocusAfterMenu = useRef(false);
  const toggleKeysVisible = () => {
    if (keysVisible) clearMobileModifiers();
    setKeysVisible((v) => !v);
    if (isMobile) return;
    refocusAfterMenu.current = true;
    requestAnimationFrame(() => session.focusTerminal());
  };
  const onMenuCloseAutoFocus = (event: Event) => {
    if (!refocusAfterMenu.current) return;
    refocusAfterMenu.current = false;
    event.preventDefault();
    session.focusTerminal();
  };
  const control: TerminalControlProps = {
    isMobile,
    status: session.status,
    windowZoomed,
    display: storedDisplay,
    keysVisible,
    uploadingImage,
    onDisplay: lease.selectDisplay,
    onToggleKeysVisible: toggleKeysVisible,
    onRefresh: session.sendRefresh,
    onInsertImage: handleInsertImageClick,
    onMenuCloseAutoFocus
  };
  return (
    <div className="relative flex flex-1 flex-col h-full min-h-0 bg-terminal-bg">
      <input
        ref={imageInputRef}
        type="file"
        data-slot="terminal-image-input"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleImageInputChange}
      />
      {controlsSlot === undefined
        ? <TerminalHeader {...control} titleText={header.titleText} path={header.path} switcher={header.switcher} />
        : controlsSlot && shown && createPortal(<TerminalControls {...control} place={header.path} pin={header.pin} />, controlsSlot)}
      {restoreHint && session.status !== "closed" && (
        <TerminalRestoreHintBar
          hint={restoreHint}
          canSendInput={session.status === "connected"}
          onFill={(cmd) => {
            if (session.status !== "connected") return;
            // Clear any existing prompt text (Ctrl-E + Ctrl-U) before filling
            // so repeated Fill clicks never concatenate duplicate commands.
            session.sendInput(`\u0005\u0015${cmd}`);
            session.focusTerminal();
          }}
          onDismiss={() => onDismissRestoreHint?.()}
        />
      )}
      {session.status === "closed" ? <TerminalClosedNotice /> : (
        <TerminalShell
          ref={terminalShellRef}
          isMobile={isMobile}
          firstPaintReady={session.firstPaintReady}
          scrolledBack={session.scrolledBack}
          hasSelection={session.hasSelection}
          customPasteEnabled={canPaste}
          pasteOnly={pasteOnly}
          showPaste={showPaste}
          dragOverImage={dragOverImage}
          nextExpandLabel={session.nextExpandLabel}
          keysVisible={keysVisible}
          selectionHandles={selectionHandles}
          copyPlace={copyPlace}
          selectionBarRef={selectionBarRef}
          copyButtonRef={copyButtonRef}
          loupeRef={loupeRef}
          loupeSlice={loupeSlice}
          copiedPlace={copiedPlace}
          terminalShellStyle={Object.keys(terminalShellStyle).length > 0 ? terminalShellStyle : undefined}
          terminalViewportRef={terminalViewportRef}
          terminalContainerRef={terminalContainerRef}
          onScrollToBottom={session.scrollToBottom}
          onExpandSelection={handleExpandSelection}
          onCopySelection={handleCopySelection}
          onPasteFromClipboard={handlePasteFromClipboard}
          onPasteCapture={handleTerminalPasteCapture}
          onDragEnter={handleTerminalDragEnter}
          onDragOver={handleTerminalDragOver}
          onDragLeave={handleTerminalDragLeave}
          onDrop={handleTerminalDrop}
          onBeginSelectionHandleDrag={beginSelectionHandleDrag}
        />
      )}
      {children}
      {/* The keys: on a phone over the terminal's foot, lifted above the
          keyboard (the terminal lifts out of their way); on a desktop under
          the terminal, which gives them its room. */}
      {keysVisible && session.status !== "closed" && (
        <div ref={mobileInputBarRef} className={isMobile ? "absolute inset-x-0 bottom-0 z-40" : "shrink-0"} style={isMobile && keyboardLift > 0 ? { bottom: keyboardLift } : undefined}>
          <MobileInputBar
            sendInput={session.sendInput}
            focusTerminal={session.focusTerminal}
            keepTerminalFocused={!isMobile}
            ctrlState={mobileCtrlState}
            altState={mobileAltState}
            shiftState={mobileShiftState}
            onToggleCtrl={toggleMobileCtrl}
            onToggleAlt={toggleMobileAlt}
            onToggleShift={toggleMobileShift}
            onConsumeOneshotModifiers={consumeMobileOneshotModifiers}
          />
        </div>
      )}
    </div>
  );
}

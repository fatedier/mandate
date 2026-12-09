import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTerminalSession } from "@/hooks/useTerminalSession";
import { useTerminalGeometry } from "@/hooks/useTerminalGeometry";
import { useVisualViewport } from "@/hooks/useVisualViewport";
import { StateMessage } from "@/components/ViewState";
import { MobileInputBar } from "./MobileInputBar";
import { useMobileTerminalModifiers } from "./useMobileTerminalModifiers";
import { useTerminalMobileKeyboardLayout } from "./useTerminalMobileKeyboardLayout";
import { useSelectionPlacement } from "./useSelectionPlacement";
import { createPortal } from "react-dom";
import { TerminalControls, TerminalHeader, type TerminalControlProps, type TerminalHeaderProps, type TerminalTabMove } from "./TerminalHeader";
import { useTerminalControlsSlot } from "./terminal-controls-slot-context";
import { TerminalShell } from "./TerminalShell";
import { useSyncTerminalFitLease, useTerminalFitLease } from "./useTerminalFitLease";

type TerminalPane = NonNullable<Parameters<typeof useTerminalSession>[0]>;

/** How long the Copy button says Copied in its place, as the app's other copy buttons do. */
const COPIED_MS = 1500;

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
    /** Move left / Move right, there too: the Terminals page's tabs only. */
    move?: TerminalTabMove;
  };
  /** Laid over the terminal (the worker route's switcher sheet). */
  children?: ReactNode;
  /** False while it is kept hidden behind another tab: its controls stay
   *  out of the row. */
  shown?: boolean;
  /** Bumped after paused pane metadata polling resumes; lets an unfitted
   *  terminal request an authoritative repaint once resized to fresh bounds. */
  refreshEpoch?: number;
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

function PaneTerminal({ pane, windowZoomed, expectPid = null, header, children, shown = true, refreshEpoch = 0 }: LiveTerminalProps) {
  const isMobile = useIsMobile();
  const { keyboardOffset, keyboardHeight } = useVisualViewport(isMobile && shown);
  const keyboardOpen = isMobile && keyboardHeight > 50;
  const keyboardLift = isMobile && keyboardOffset > 50 ? keyboardOffset : 0;
  const terminalShellRef = useRef<HTMLDivElement | null>(null);
  const terminalViewportRef = useRef<HTMLDivElement | null>(null);
  const mobileInputBarRef = useRef<HTMLDivElement | null>(null);
  const copyButtonRef = useRef<HTMLButtonElement | null>(null);
  const {
    ctrlActive: mobileCtrlActive,
    altActive: mobileAltActive,
    clear: clearMobileModifiers,
    toggleCtrl: toggleMobileCtrl,
    toggleAlt: toggleMobileAlt,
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

  const { selectionHandles, copyPlace, beginSelectionHandleDrag } = useSelectionPlacement({
    isMobile,
    terminalRef: session.terminalRef,
    selectionPosition: session.selectionPosition,
    hasSelection: session.hasSelection,
    terminalShellRef,
    terminalViewportRef,
    terminalContainerRef,
    copyButtonRef,
    mobileInputBarRef,
    layout: { fitBrowser, fitWidth, keyboardOpen, keysVisible, lift: terminalLift }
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
  if (copiedPlace && session.hasSelection) setCopiedPlace(null);
  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
  }, []);
  const handleCopySelection = async () => {
    const place = copyPlace;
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

  // On a desktop Show keys or Hide keys leaves the terminal focused, from
  // the header's button or once the ⋯ menu has closed (it gives the focus
  // back to its own button otherwise). A phone keeps its keyboard closed.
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
    onDisplay: lease.selectDisplay,
    onToggleKeysVisible: toggleKeysVisible,
    onRefresh: session.sendRefresh,
    onMenuCloseAutoFocus
  };
  return (
    <div className="relative flex flex-1 flex-col h-full min-h-0 bg-terminal-bg">
      {controlsSlot === undefined
        ? <TerminalHeader {...control} titleText={header.titleText} path={header.path} switcher={header.switcher} />
        : controlsSlot && shown && createPortal(<TerminalControls {...control} place={header.path} pin={header.pin} move={header.move} />, controlsSlot)}
      {session.status === "closed" ? <TerminalClosedNotice /> : (
        <TerminalShell
          ref={terminalShellRef}
          isMobile={isMobile}
          firstPaintReady={session.firstPaintReady}
          scrolledBack={session.scrolledBack}
          hasSelection={session.hasSelection}
          keysVisible={keysVisible}
          selectionHandles={selectionHandles}
          copyPlace={copyPlace}
          copyButtonRef={copyButtonRef}
          copiedPlace={copiedPlace}
          terminalShellStyle={Object.keys(terminalShellStyle).length > 0 ? terminalShellStyle : undefined}
          terminalViewportRef={terminalViewportRef}
          terminalContainerRef={terminalContainerRef}
          onScrollToBottom={session.scrollToBottom}
          onCopySelection={handleCopySelection}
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
            ctrlActive={mobileCtrlActive}
            altActive={mobileAltActive}
            onToggleCtrl={toggleMobileCtrl}
            onToggleAlt={toggleMobileAlt}
            onClearModifiers={clearMobileModifiers}
          />
        </div>
      )}
    </div>
  );
}

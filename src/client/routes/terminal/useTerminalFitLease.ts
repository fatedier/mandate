import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { TerminalControl, useTerminalSession } from "@/hooks/useTerminalSession";
import { useUIStore, type TerminalDisplay } from "@/store/ui";
import { displayHere } from "./terminal-display";

type TerminalPane = NonNullable<Parameters<typeof useTerminalSession>[0]>;
type SendFit = ReturnType<typeof useTerminalSession>["sendFit"];
type TerminalGeometry = { cols: number; rows: number };

interface RestoredSize {
  cols: number;
  rows: number;
  over: { cols: number; rows: number };
}

export interface TerminalFitLeaseState {
  storedDisplay: TerminalDisplay;
  auto: boolean;
  fitBrowser: boolean;
  fitWidth: boolean;
  sizedPane: TerminalPane;
  onActivity: () => void;
  onControl: (message: TerminalControl) => boolean;
  selectDisplay: (next: TerminalDisplay) => void;
  /** Internal lease coordination refs consumed by `useSyncTerminalFitLease`. */
  sync: {
    sendFitRef: MutableRefObject<SendFit | null>;
    sendFitLaterRef: MutableRefObject<(() => void) | null>;
    noteUseRef: MutableRefObject<() => void>;
  };
}

/**
 * Owns a terminal pane's Auto / Screen / Small display mode and tmux fit-lease
 * state: tracks whether this viewer is the active holder (`usedLast`), applies
 * temporary `given-back` pane dimensions until the next snapshot arrives, and
 * handles user-activity / control callbacks passed into `useTerminalSession`.
 */
export function useTerminalFitLease({
  pane,
  isMobile,
  shown
}: {
  pane: TerminalPane;
  isMobile: boolean;
  shown: boolean;
}): TerminalFitLeaseState {
  // Display is the device's, carried across panes (useUIStore). On Auto the
  // terminal is fitted to this screen while it is the one used last: given
  // back to a terminal on its window used since (the server says so on its
  // socket), it shows the pane's own size until it is used again here.
  const storedDisplay = useUIStore((s) => s.terminalDisplay);
  const setDisplay = useUIStore((s) => s.setTerminalDisplay);
  const display = displayHere(storedDisplay, isMobile);
  const auto = display === "auto";
  const fitWidth = display === "small";

  const [usedLast, setUsedLast] = useState(true);
  // Given back to a terminal on its window used since (the server's word on
  // this terminal's own socket, ahead of anything after it): the server let
  // the window go; this one shows the pane's own size until a snapshot newer
  // than the size it had says otherwise.
  const [restored, setRestored] = useState<RestoredSize | null>(null);
  const [prevShown, setPrevShown] = useState(shown);

  // Shown again while Auto had yielded: reclaim immediately so the active
  // render already reflects `fitBrowser = true`.
  if (shown !== prevShown) {
    setPrevShown(shown);
    if (shown && auto && !usedLast) {
      setUsedLast(true);
      setRestored(null);
    }
  }

  // The notice's size is gone for good once used again or once a snapshot
  // brings a newer pane dimension.
  const restoredStale =
    restored !== null &&
    (usedLast ||
      (pane.paneWidth ?? 0) !== restored.over.cols ||
      (pane.paneHeight ?? 0) !== restored.over.rows);
  if (restoredStale) setRestored(null);

  const fitBrowser = display === "screen" || (auto && usedLast);

  const sizedPane = useMemo(() => {
    if (
      !restored ||
      usedLast ||
      (pane.paneWidth ?? 0) !== restored.over.cols ||
      (pane.paneHeight ?? 0) !== restored.over.rows
    ) {
      return pane;
    }
    return { ...pane, paneWidth: restored.cols, paneHeight: restored.rows };
  }, [pane, restored, usedLast]);

  // Used here: on Auto, given back, it is fitted again; fitted, the server
  // hears so each time (its fit asked again, ahead of what is typed: a
  // window another pane's viewer took comes back before the keys reach it).
  const autoRef = useRef(auto);
  const usedLastRef = useRef(usedLast);
  const shownRef = useRef(shown);
  const paneRef = useRef(pane);
  const sendFitRef = useRef<SendFit | null>(null);
  const sendFitLaterRef = useRef<(() => void) | null>(null);
  const noteUseRef = useRef<() => void>(() => {});

  useEffect(() => {
    autoRef.current = auto;
    usedLastRef.current = usedLast;
    shownRef.current = shown;
    paneRef.current = pane;
  }, [auto, usedLast, shown, pane]);

  const onActivity = useCallback(() => {
    if (!autoRef.current || !shownRef.current) return;
    noteUseRef.current();
    if (!usedLastRef.current) {
      usedLastRef.current = true;
      setUsedLast(true);
      setRestored(null);
      return;
    }
    sendFitLaterRef.current?.();
  }, []);

  const onControl = useCallback((message: TerminalControl) => {
    if (message.type !== "given-back" || !autoRef.current || !usedLastRef.current) return false;
    const current = paneRef.current;
    if (message.cols && message.rows && current) {
      setRestored({
        cols: message.cols,
        rows: message.rows,
        over: { cols: current.paneWidth ?? 0, rows: current.paneHeight ?? 0 }
      });
    }
    usedLastRef.current = false;
    setUsedLast(false);
    return true;
  }, []);

  const selectDisplay = useCallback(
    (next: TerminalDisplay) => {
      // Chosen (Auto again, given back, included): it is used here.
      noteUseRef.current();
      if (next === "auto") {
        usedLastRef.current = true;
        setUsedLast(true);
        setRestored(null);
      }
      setDisplay(next);
    },
    [setDisplay]
  );

  return {
    storedDisplay,
    auto,
    fitBrowser,
    fitWidth,
    sizedPane,
    onActivity,
    onControl,
    selectDisplay,
    sync: {
      sendFitRef,
      sendFitLaterRef,
      noteUseRef
    }
  };
}

/**
 * Drives fit-lease lifecycle effects once `useTerminalSession` and
 * `useTerminalGeometry` have mounted: dormant/revalidate on visibility switches,
 * window focus reclamation on Auto, release when leaving fit mode or unmounting,
 * and Auto <-> This screen updates.
 */
export function useSyncTerminalFitLease(
  lease: TerminalFitLeaseState,
  {
    shown,
    sendFit,
    noteUse,
    geometry
  }: {
    shown: boolean;
    sendFit: SendFit;
    noteUse: () => void;
    geometry: MutableRefObject<TerminalGeometry>;
  }
): void {
  const { auto, fitBrowser, onActivity, sync } = lease;
  const { sendFitRef, sendFitLaterRef, noteUseRef } = sync;

  useEffect(() => {
    noteUseRef.current = noteUse;
  }, [noteUse, noteUseRef]);

  useEffect(() => {
    sendFitRef.current = sendFit;
    sendFitLaterRef.current = () => sendFit(geometry.current, { auto: true });
  }, [sendFit, geometry, sendFitRef, sendFitLaterRef]);

  // Combined shown & fitBrowser transitions so we inspect the previously
  // committed `fitBrowser` before updating it:
  // - Leaving fit mode releases the window's fit lease (`sendFit(null)`).
  // - Returning to a visible tab calls `noteUse()` and revalidates whenever
  //   `fitBrowser` was already true on the previous commit (including when
  //   `given-back` was batched with `shown: false -> true`, where
  //   `useTerminalGeometry` only unfreezes and emits no resize callback). When
  //   `fitBrowser` flipped `false -> true` across this commit,
  //   `useTerminalGeometry` already measured and sent the replacement fit.
  // - Hiding a fitted tab marks its retained lease dormant so it never
  //   reclaims a shared window during the visible tab's reconnect grace window.
  const prevState = useRef({ shown, fitBrowser });
  useEffect(() => {
    const prev = prevState.current;
    prevState.current = { shown, fitBrowser };
    if (prev.fitBrowser && !fitBrowser) {
      sendFit(null);
    }
    if (shown && !prev.shown) {
      noteUse();
      if (fitBrowser && prev.fitBrowser) {
        sendFit(geometry.current, { auto, revalidate: true });
      }
    } else if (!shown && prev.shown && fitBrowser) {
      sendFit(geometry.current, { auto, ifHeld: true, dormant: true });
    }
  }, [shown, fitBrowser, auto, sendFit, geometry, noteUse]);

  // On Auto, the page back in view (another app or window left for this
  // one) is this terminal used again.
  useEffect(() => {
    if (!shown || !auto) return undefined;
    const back = () => {
      if (document.visibilityState === "visible") onActivity();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
  }, [shown, auto, onActivity]);

  // Fitted, switched between Auto and This screen: the server hears which,
  // as only Auto is given back. When hidden, update only an already-held lease
  // (`ifHeld`) so a hidden tab never steals a window from the shown tab.
  const autoBefore = useRef(auto);
  useEffect(() => {
    const switched = autoBefore.current !== auto;
    autoBefore.current = auto;
    if (switched && fitBrowser) {
      sendFit(geometry.current, shown ? { auto } : { auto, ifHeld: true, dormant: true });
    }
  }, [auto, fitBrowser, shown, sendFit, geometry]);

  useEffect(() => () => {
    sendFitRef.current?.(null);
  }, [sendFitRef]);
}

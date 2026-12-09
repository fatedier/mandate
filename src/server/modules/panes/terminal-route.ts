import type { Hono } from "hono";
import type { UpgradeWebSocket, WSContext } from "hono/ws";
import { API_ROUTES } from "../../../shared/api-contracts.js";
import { parseRawInputMessage, type TmuxRuntime } from "../../runtime/runtimes/tmux-runtime.js";
import type { ViewerHandle } from "../../runtime/pane-runtime.js";
import { errorText } from "../../../shared/error-text.js";

// Thin dispatcher: parse `?paneId=...&cols=...&rows=...` from the upgrade URL
// and hand off to the tmux runtime's attachViewer, which speaks to any pane by
// id. All per-pane plumbing (pipe, fit lease, send-keys) lives inside it.

const MIN_COLS = 20, MAX_COLS = 300;
const MIN_ROWS = 8, MAX_ROWS = 200;
const DEFAULT_COLS = 80, DEFAULT_ROWS = 24;
const MIN_HISTORY_ROWS = 0, MAX_HISTORY_ROWS = 5000;
const DEFAULT_HISTORY_ROWS = 1000;

/** Closed with this when the pane it names is gone, or its id now belongs to
 *  another pane (tmux gives ids out again after its server restarts). */
export const PANE_CLOSED_CODE = 4404;

export interface TerminalRouteDeps {
  tmuxRuntime: Pick<TmuxRuntime, "attachViewer">;
  /** The pid of the pane that holds `paneId` now, null when none does. */
  panePid: (paneId: string) => Promise<number | null>;
}

export function mountTerminalRoute(
  app: Hono,
  upgradeWebSocket: UpgradeWebSocket,
  deps: TerminalRouteDeps
): void {
  app.get(
    API_ROUTES.terminal,
    upgradeWebSocket((c) => {
      const url = new URL(c.req.url);
      const paneId = url.searchParams.get("paneId");
      const cols = clampInt(url.searchParams.get("cols"), DEFAULT_COLS, MIN_COLS, MAX_COLS);
      const rows = clampInt(url.searchParams.get("rows"), DEFAULT_ROWS, MIN_ROWS, MAX_ROWS);
      const historyRows = clampInt(
        url.searchParams.get("historyRows"),
        DEFAULT_HISTORY_ROWS,
        MIN_HISTORY_ROWS,
        MAX_HISTORY_ROWS
      );
      const fit = url.searchParams.get("fit") === "1";
      // On Auto: a terminal on the window used after this viewer takes it back.
      const auto = url.searchParams.get("auto") === "1";
      const resume = auto && url.searchParams.get("resume") === "1";

      const pidParam = url.searchParams.get("pid");
      const expectPid = pidParam && Number.isFinite(Number(pidParam)) ? Number(pidParam) : null;
      let viewer: TerminalViewer | null = null;
      const letGo = () => {
        viewer?.detach();
        viewer = null;
      };

      return {
        onOpen: (_event, ws) => {
          if (!paneId) {
            ws.close(1008, "paneId required");
            return;
          }
          viewer = openTerminalViewer({ paneId, expectPid, cols, rows, fit, auto, resume, historyRows }, ws, deps);
        },
        // Hono's WSContext exposes no addEventListener API, so the runtime
        // can't subscribe to messages itself — route every browser→server
        // frame through the viewer.
        onMessage: (event) => {
          viewer?.handleMessage(event.data);
        },
        onClose: letGo,
        onError: letGo
      };
    })
  );
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

interface TerminalViewer {
  handleMessage(data: unknown): void;
  detach(): void;
}

/** How long a pid answer stands for non-input control frames (fit, resize,
 *  refresh) or runtimes without atomic per-input pid verification. Input frames
 *  on TmuxRuntime verify `#{pane_pid}` atomically inside tmux `if-shell -F` so
 *  typing never blocks on a separate `display-message` round-trip. */
export const PID_RECHECK_MS = 1000;

/** Attaches a viewer to the pane. Given the pid the page knows the pane by,
 *  the attach waits for tmux to say that pane still holds the id. Afterwards:
 *  - Input frames go straight to runtimes with `inputChecksPid` (which check
 *    `#{pane_pid}` atomically inside tmux and invoke `onPidMismatch` on
 *    mismatch or respawn, closing with 4404 without delivering bytes).
 *  - Control frames after a quiet longer than PID_RECHECK_MS re-verify via
 *    `panePid` first, queueing frames in order.
 *  - Unexpected pipe EOF invalidates `confirmedAt` immediately and runs a
 *    proactive check so closed panes drop with 4404 before any key is sent. */
export function openTerminalViewer(
  params: { paneId: string; expectPid: number | null; cols: number; rows: number; fit: boolean; auto?: boolean; resume?: boolean; historyRows: number },
  ws: WSContext,
  deps: TerminalRouteDeps
): TerminalViewer {
  let handle: ViewerHandle | null = null;
  let gone = false;
  let checking = false;
  let confirmedAt = 0;
  let pipeEpoch = 0;
  const waiting: unknown[] = [];
  // The viewer left while its frames waited on a recheck: what it sent is
  // still its word (TmuxRuntime takes a detached viewer's input), so it goes
  // to the pane once tmux says the pane is the same one, and nowhere if not.
  let leftWith: ViewerHandle | null = null;
  const close = (code: number, reason: string) => {
    gone = true;
    waiting.length = 0;
    handle?.detach();
    handle = null;
    ws.close(code, reason);
  };
  const flush = () => { for (const data of waiting.splice(0)) void handle?.handleMessage(data); };
  const handlePipeEnded = () => {
    if (gone) return;
    pipeEpoch += 1;
    confirmedAt = 0;
    if (handle && !checking) check();
  };
  const handlePidMismatch = () => {
    if (!gone) close(PANE_CLOSED_CODE, "pane closed");
  };
  const attach = () => {
    // The handle comes back at once (the attach's tmux work is the first
    // steps of the pane's turn), so every frame from here on takes its place
    // in that turn as it comes.
    try {
      handle = deps.tmuxRuntime.attachViewer(
        params.paneId,
        ws,
        { cols: params.cols, rows: params.rows },
        {
          fit: params.fit,
          auto: params.auto === true,
          resume: params.resume === true,
          historyRows: params.historyRows,
          ...(params.expectPid !== null
            ? {
                expectPid: params.expectPid,
                onPidMismatch: handlePidMismatch,
                onPipeEnded: handlePipeEnded
              }
            : {})
        }
      );
    } catch (err: unknown) {
      ws.close(1011, errorText(err, "attach failed"));
      return;
    }
    flush();
  };
  const check = () => {
    checking = true;
    const checkEpoch = pipeEpoch;
    void deps.panePid(params.paneId).then(
      (pid) => {
        checking = false;
        if (pid !== params.expectPid) {
          if (leftWith) {
            leftWith = null;
            waiting.length = 0;
            return;
          }
          if (!gone) close(PANE_CLOSED_CODE, "pane closed");
          return;
        }
        // Pipe EOF arrived while this check was in flight: the answer may
        // predate the EOF, so re-verify before trusting or flushing frames.
        if (pipeEpoch !== checkEpoch) {
          if (!gone || leftWith) check();
          return;
        }
        if (leftWith) {
          const sent = leftWith;
          leftWith = null;
          const frames = waiting.splice(0);
          for (const data of frames) void sent.handleMessage(data);
          return;
        }
        if (gone) return;
        confirmedAt = Date.now();
        if (handle) flush();
        else attach();
      },
      (err: unknown) => {
        checking = false;
        const hadWaiting = waiting.length > 0;
        leftWith = null;
        waiting.length = 0;
        if (gone) return;
        // A proactive background check with no waiting client frames should
        // leave confirmedAt = 0 (forcing the next message to re-check) rather
        // than dropping the socket on a transient tmux error.
        if (handle && !hadWaiting) return;
        close(1011, errorText(err, handle ? "pane check failed" : "attach failed"));
      }
    );
  };
  if (params.expectPid === null) attach();
  else check();
  return {
    handleMessage: (data) => {
      if (gone) return;
      if (params.expectPid === null) {
        if (handle) void handle.handleMessage(data);
        return;
      }
      if (handle && !checking && waiting.length === 0) {
        if (handle.inputChecksPid && parseRawInputMessage(data) !== null) {
          void handle.handleMessage(data);
          return;
        }
        if (Date.now() - confirmedAt < PID_RECHECK_MS) {
          void handle.handleMessage(data);
          return;
        }
      }
      waiting.push(data);
      if (handle && !checking) check();
    },
    detach: () => {
      gone = true;
      if (checking && handle && waiting.length > 0) leftWith = handle;
      else waiting.length = 0;
      handle?.detach();
      handle = null;
    }
  };
}

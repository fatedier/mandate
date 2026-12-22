import { sha256 } from "../crypto/hash.js";
import { execFileText } from "../process/exec.js";
import { FIELD_SEP, parseSeparatedLines, redactSecrets, stripAnsi, tailLines, toNumber } from "../text/text.js";
import { DEFAULT_TMUX, isTmuxNotInstalled, type TmuxClient } from "./tmux-commands.js";
import { stallWatch } from "../diagnostics/stall-watch.js";
import { beginPoll, captureReason, noteRefreshChange, paneFacts, type PaneNow } from "./pane-capture-cache.js";
import type {
  PaneProcessInfo,
  RawTmuxPane,
  RawTmuxSession,
  RawTmuxState,
  RawTmuxWindow,
  TmuxCaptureOptions
} from "./tmux-types.js";

const WINDOW_FIELDS = [
  "sessionName",
  "windowId",
  "windowIndex",
  "windowName",
  "windowActive",
  "windowPanes",
  "windowLayout",
  "windowZoomed",
  // Read for the capture cache, not carried into the state.
  "windowActivity"
];

const PANE_FIELDS = [
  "sessionName",
  "windowId",
  "paneId",
  "windowIndex",
  "windowName",
  "paneIndex",
  "paneActive",
  "windowActive",
  "currentPath",
  "currentCommand",
  "paneTitle",
  "panePid",
  "paneTty",
  "paneWidth",
  "paneHeight",
  // Read for the capture cache, not carried into the state.
  "historySize"
];

const SESSION_FIELDS = ["sessionName", "sessionWindows", "sessionAttached", "created"];
const PANE_CAPTURE_STAGGER_MAX_MS = 40;
const paneActivity = new Map<string, { hash: string; changedAt: string }>();

type TmuxSessionRow = Omit<RawTmuxSession, "sessionWindows" | "sessionAttached"> & {
  sessionWindows: string;
  sessionAttached: string;
};

type TmuxWindowRow = Omit<RawTmuxWindow, "windowIndex" | "windowActive" | "windowPanes" | "windowZoomed"> & {
  windowIndex: string;
  windowActive: string;
  windowPanes: string;
  windowZoomed: string;
  windowActivity: string;
};

type TmuxPaneRow = Omit<
  RawTmuxPane,
  | "windowIndex"
  | "paneIndex"
  | "paneActive"
  | "windowActive"
  | "panePid"
  | "paneWidth"
  | "paneHeight"
  | "capture"
  | "styledCapture"
  | "captureHash"
  | "changedAt"
  | "preview"
  | "processes"
  | "foregroundProcesses"
> & {
  windowIndex: string;
  paneIndex: string;
  paneActive: string;
  windowActive: string;
  panePid: string;
  paneWidth: string;
  paneHeight: string;
  historySize: string;
};

/** Maximum trailing lines sent in each pane's UI preview over SSE. 40 lines
 *  covers the tallest worker layout board pane (~36 lines at 680px) while
 *  `pane.capture` keeps the full `captureLines` window for analyzers and pane monitors. */
export const PANE_PREVIEW_MAX_LINES = 40;

export async function capturePanePreview(
  paneId: string,
  lines: number,
  client: TmuxClient = DEFAULT_TMUX
): Promise<string> {
  const res = await capturePane(paneId, lines, client);
  return tailLines(redactSecrets(res.plain), lines);
}

export function tmuxWindowKey(
  windowOrPane: Pick<RawTmuxWindow | RawTmuxPane, "sessionName" | "windowName">
) {
  return `${windowOrPane.sessionName}:${windowOrPane.windowName}`;
}

export async function getRawTmuxState(
  captureLines: number,
  options: TmuxCaptureOptions = {},
  client: TmuxClient = DEFAULT_TMUX
): Promise<RawTmuxState> {
  const enumeratedAt = new Date().toISOString();
  let tmuxMissing = false;
  let windowsAnswered = true;
  let panesAnswered = true;
  const swallow = (err: unknown) => {
    if (err instanceof Error && isTmuxNotInstalled({ error: err })) tmuxMissing = true;
    return [];
  };
  const swallowWindows = (err: unknown) => {
    windowsAnswered = false;
    return swallow(err);
  };
  const swallowPanes = (err: unknown) => {
    panesAnswered = false;
    return swallow(err);
  };
  const [sessions, windows, panes] = await Promise.all([
    listTmux<TmuxSessionRow>(["list-sessions"], SESSION_FIELDS, client).catch(swallow),
    listTmux<TmuxWindowRow>(["list-windows", "-a"], WINDOW_FIELDS, client).catch(swallowWindows),
    listTmux<TmuxPaneRow>(["list-panes", "-a"], PANE_FIELDS, client).catch(swallowPanes)
  ]);

  const forceWindowIds = new Set<string>(options.forceWindowIds ?? []);
  const monitorWindowKeys = options.monitorWindowKeys instanceof Set ? options.monitorWindowKeys : null;
  const cache = options.captureCache ?? null;
  const poll = cache ? beginPoll(cache) : 0;
  const windowPaneCounts = new Map<string, number>(
    windows.map((window): [string, number] => [window.windowId, toNumber(window.windowPanes, 1)])
  );
  const windowActivity = new Map(windows.map((window): [string, number] => [window.windowId, Number.parseInt(window.windowActivity, 10)]));
  const historySizes = new Map(panes.map((pane): [string, string] => [pane.paneId, pane.historySize]));
  const normalizedPanes: RawTmuxPane[] = panes.map(({ historySize: _history, ...pane }: TmuxPaneRow) => ({
    ...pane,
    paneActive: pane.paneActive === "1",
    windowActive: pane.windowActive === "1",
    windowIndex: toNumber(pane.windowIndex),
    paneIndex: toNumber(pane.paneIndex),
    panePid: toNumber(pane.panePid),
    paneWidth: toNumber(pane.paneWidth),
    paneHeight: toNumber(pane.paneHeight),
    capture: "",
    styledCapture: "",
    captureHash: "",
    changedAt: paneActivity.get(paneActivityKey({ paneId: pane.paneId }))?.changedAt || "",
    preview: "",
    processes: [],
    foregroundProcesses: []
  }));

  prunePaneActivity(new Set(normalizedPanes.map((pane) => paneActivityKey(pane))));

  const ttysToQuery: string[] = [];
  for (const pane of normalizedPanes) {
    const windowPaneCount = windowPaneCounts.get(pane.windowId) ?? 1;
    if (shouldCapturePane(pane, windowPaneCount, forceWindowIds, monitorWindowKeys) && pane.paneTty) {
      ttysToQuery.push(pane.paneTty);
    }
  }
  const processesPromise = listProcessesForTtys(ttysToQuery, client);

  await mapLimit(normalizedPanes, 8, async (pane, index) => {
    const windowPaneCount = windowPaneCounts.get(pane.windowId) ?? 1;
    if (!shouldCapturePane(pane, windowPaneCount, forceWindowIds, monitorWindowKeys)) {
      return;
    }
    const facts = paneFacts(pane, historySizes.get(pane.paneId), captureLines);
    const reason = cache ? captureReason(cache, pane.paneId, facts, windowActivity.get(pane.windowId), forceWindowIds.has(pane.windowId)) : "new";
    const held = cache?.panes.get(pane.paneId);
    if (reason === null && held) {
      // Nothing tmux reports changed since its last capture: what that gave.
      // Its processes are read anew: a child can end without output.
      Object.assign(pane, { capture: held.capture, styledCapture: held.styledCapture, captureHash: held.captureHash, preview: held.preview });
      const processesByTty = await processesPromise;
      pane.processes = [...(processesByTty.get(normalizeTtyName(pane.paneTty)) ?? [])];
      pane.foregroundProcesses = pane.processes.filter((process) => process.state.includes("+"));
      pane.changedAt = updatePaneChangedAt(pane);
      return;
    }
    await delay(captureStaggerDelayMs(index));
    const startedAtMs = cache?.now() ?? 0;
    const [capture, processesByTty] = await Promise.all([
      capturePane(pane.paneId, captureLines, client),
      processesPromise
    ]);
    const text = stallWatch.run("tmux pane text", () => redactSecrets(capture.plain));
    pane.capture = text;
    pane.styledCapture = capture.styled;
    pane.processes = [...(processesByTty.get(normalizeTtyName(pane.paneTty)) ?? [])];
    pane.foregroundProcesses = pane.processes.filter((process) => process.state.includes("+"));
    stallWatch.run("tmux pane text", () => {
      pane.captureHash = sha256(`${pane.currentPath}\n${pane.currentCommand}\n${text}\n${capture.styled}`);
      pane.changedAt = updatePaneChangedAt(pane);
      pane.preview = tailLines(text, Math.min(captureLines, PANE_PREVIEW_MAX_LINES));
    });
    if (!cache) return;
    const suspect = reason === "refresh" && held !== undefined && held.captureHash !== pane.captureHash
      && noteRefreshChange(cache, held, await paneNowOf(pane.paneId, captureLines, client));
    cache.panes.set(pane.paneId, {
      startedAtMs, poll, suspect, facts, capture: text, styledCapture: capture.styled, captureHash: pane.captureHash, preview: pane.preview
    });
  });
  if (cache) {
    const present = new Set(normalizedPanes.map((pane) => pane.paneId));
    for (const paneId of cache.panes.keys()) if (!present.has(paneId)) cache.panes.delete(paneId);
  }

  return {
    sessions: sessions.map((session): RawTmuxSession => ({
      ...session,
      sessionWindows: toNumber(session.sessionWindows),
      sessionAttached: toNumber(session.sessionAttached)
    })),
    windows: windows.map(({ windowActivity: _activity, ...window }: TmuxWindowRow): RawTmuxWindow => ({
      ...window,
      windowIndex: toNumber(window.windowIndex),
      windowActive: window.windowActive === "1",
      windowPanes: toNumber(window.windowPanes),
      windowZoomed: window.windowZoomed === "1"
    })),
    panes: normalizedPanes,
    enumeratedAt,
    ...(windowsAnswered ? { windowsAnswered: true } : {}),
    ...(panesAnswered ? { panesAnswered: true } : {}),
    ...(tmuxMissing ? { tmuxMissing: true } : {})
  };
}

export function captureStaggerDelayMs(index: number, random = Math.random): number {
  if (index <= 0) return 0;
  return Math.floor(random() * PANE_CAPTURE_STAGGER_MAX_MS);
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function format(fields: string[]) {
  return fields.map((field) => {
    const tmuxName = {
      sessionName: "session_name",
      sessionWindows: "session_windows",
      sessionAttached: "session_attached",
      created: "session_created_string",
      windowId: "window_id",
      windowIndex: "window_index",
      windowName: "window_name",
      windowActive: "window_active",
      windowPanes: "window_panes",
      windowLayout: "window_layout",
      windowZoomed: "window_zoomed_flag",
      windowActivity: "window_activity",
      historySize: "history_size",
      paneId: "pane_id",
      paneIndex: "pane_index",
      paneActive: "pane_active",
      currentPath: "pane_current_path",
      currentCommand: "pane_current_command",
      paneTitle: "pane_title",
      panePid: "pane_pid",
      paneTty: "pane_tty",
      paneWidth: "pane_width",
      paneHeight: "pane_height"
    }[field];
    return `#{${tmuxName}}`;
  }).join(FIELD_SEP);
}

async function listTmux<T extends object>(
  args: string[],
  fields: string[],
  client: TmuxClient
): Promise<T[]> {
  const output = await execFileText(
    "tmux",
    [...client.socketArgs, ...args, "-F", format(fields)],
    undefined,
    client.runner
  );
  return parseSeparatedLines(output, fields) as T[];
}

const PANE_NOW_FIELDS = ["windowActivity", "windowId", "paneWidth", "paneHeight", "currentCommand", "currentPath", "panePid", "historySize"];

/** A pane's window activity and facts as tmux reports them now; null when
 *  they cannot be read. */
async function paneNowOf(paneId: string, captureLines: number, client: TmuxClient): Promise<PaneNow | null> {
  try {
    const out = await execFileText("tmux", [...client.socketArgs, "display-message", "-p", "-t", paneId, format(PANE_NOW_FIELDS)], undefined, client.runner);
    const row = parseSeparatedLines(out, PANE_NOW_FIELDS)[0];
    const activitySec = Number.parseInt(row?.windowActivity ?? "", 10);
    if (!row || !Number.isFinite(activitySec)) return null;
    const facts = paneFacts({
      windowId: row.windowId ?? "", paneWidth: toNumber(row.paneWidth), paneHeight: toNumber(row.paneHeight),
      currentCommand: row.currentCommand ?? "", currentPath: row.currentPath ?? "", panePid: toNumber(row.panePid)
    }, row.historySize, captureLines);
    return { activitySec, facts };
  } catch {
    return null;
  }
}

async function capturePane(paneId: string, captureLines: number, client: TmuxClient) {
  try {
    const styled = await execFileText(
      "tmux",
      [...client.socketArgs, "capture-pane", "-t", paneId, "-e", "-p", "-S", `-${captureLines}`],
      undefined,
      client.runner
    );
    // trimEnd, not `/\s+$/g`: -e keeps coloured spaces, and a long run of
    // them before more text made that backtrack quadratically.
    return stallWatch.run("tmux pane text", () => {
      const trimmedStyled = styled.trimEnd();
      return { plain: stripAnsi(trimmedStyled).trimEnd(), styled: trimmedStyled };
    });
  } catch {
    return { plain: "", styled: "" };
  }
}

async function mapLimit<T>(items: T[], limit: number, mapper: (item: T, index: number) => Promise<void>) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await mapper(item, index);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function shouldCapturePane(
  pane: RawTmuxPane,
  windowPaneCount: number,
  forceWindowIds = new Set<string>(),
  monitorWindowKeys: Set<string> | null = null
) {
  if (monitorWindowKeys && !monitorWindowKeys.has(tmuxWindowKey(pane)) && !forceWindowIds.has(pane.windowId)) {
    return false;
  }
  if (forceWindowIds.has(pane.windowId)) {
    return true;
  }
  if (monitorWindowKeys && monitorWindowKeys.has(tmuxWindowKey(pane))) {
    return true;
  }
  if (pane.paneActive) {
    return true;
  }
  if (pane.currentCommand && pane.currentCommand !== "zsh" && pane.currentCommand !== "bash" && pane.currentCommand !== "fish") {
    return true;
  }
  return windowPaneCount <= 2;
}

function updatePaneChangedAt(pane: RawTmuxPane) {
  const key = paneActivityKey(pane);
  if (!pane.captureHash) {
    return paneActivity.get(key)?.changedAt || "";
  }

  const existing = paneActivity.get(key);
  if (existing?.hash === pane.captureHash) {
    return existing.changedAt;
  }

  const changedAt = new Date().toISOString();
  paneActivity.set(key, {
    hash: pane.captureHash,
    changedAt
  });
  return changedAt;
}

function paneActivityKey(pane: Pick<RawTmuxPane, "paneId">) {
  return pane.paneId;
}

function prunePaneActivity(activePaneKeys: Set<string>) {
  for (const paneKey of paneActivity.keys()) {
    if (!activePaneKeys.has(paneKey)) {
      paneActivity.delete(paneKey);
    }
  }
}

const PS_BATCH_TTY_LIMIT = 64;

function normalizeTtyName(paneTty: string): string {
  if (!paneTty) return "";
  return paneTty.replace(/^\/dev\//, "");
}

/** Fetches process lists for multiple tmux pane ttys in batched `ps` calls
 *  instead of one fork per pane. Falls back to per-tty queries if a batch fails
 *  (e.g. a pane closed between `list-panes` and `ps`). */
export async function listProcessesForTtys(
  paneTtys: readonly string[],
  client: TmuxClient
): Promise<Map<string, PaneProcessInfo[]>> {
  const uniqueRaw = new Map<string, string>();
  for (const raw of paneTtys) {
    const normalized = normalizeTtyName(raw);
    if (normalized && !uniqueRaw.has(normalized)) uniqueRaw.set(normalized, raw);
  }
  const result = new Map<string, PaneProcessInfo[]>();
  const keys = [...uniqueRaw.keys()];
  if (keys.length === 0) return result;
  if (keys.length === 1) {
    const key = keys[0]!;
    result.set(key, await listPaneProcesses(uniqueRaw.get(key)!, client));
    return result;
  }

  for (let offset = 0; offset < keys.length; offset += PS_BATCH_TTY_LIMIT) {
    const chunk = keys.slice(offset, offset + PS_BATCH_TTY_LIMIT);
    // Map both full normalized tty (`ttys001`, `pts/3`) and BSD short form (`s001`) back to key.
    const aliasToKey = new Map<string, string>();
    for (const key of chunk) {
      aliasToKey.set(key, key);
      if (key.startsWith("tty")) aliasToKey.set(key.slice(3), key);
    }
    try {
      const output = await execFileText(
        "ps",
        // Use `stat=` (not `state=`): both macOS and Linux procps include `+`
        // for the foreground process group in `stat=`, whereas Linux `state=` omits it.
        ["-t", chunk.join(","), "-o", "tty=,pid=,ppid=,stat=,command="],
        undefined,
        client.runner
      );
      for (const line of output.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const match = trimmed.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
        if (!match) continue;
        const rawTty = match[1] ?? "";
        const key = aliasToKey.get(rawTty) ?? aliasToKey.get(normalizeTtyName(rawTty));
        if (!key) continue;
        let list = result.get(key);
        if (!list) {
          list = [];
          result.set(key, list);
        }
        if (list.length >= 30) continue;
        list.push({
          pid: toNumber(match[2]),
          ppid: toNumber(match[3]),
          state: match[4] ?? "",
          command: redactSecrets(match[5] ?? "")
        });
      }
    } catch {
      // One tty in the batch may have closed mid-poll (macOS `ps -t` exits 1
      // for the entire batch if any named tty is missing): fall back per tty.
      await mapLimit(chunk, 8, async (key) => {
        result.set(key, await listPaneProcesses(uniqueRaw.get(key)!, client));
      });
    }
  }
  return result;
}

export async function listPaneProcesses(paneTty: string, client: TmuxClient) {
  if (!paneTty) {
    return [];
  }

  try {
    const ttyName = normalizeTtyName(paneTty);
    const output = await execFileText(
      "ps",
      ["-t", ttyName, "-o", "pid=,ppid=,stat=,command="],
      undefined,
      client.runner
    );
    return output
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line): PaneProcessInfo | null => {
        const match = line.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
        if (!match) {
          return null;
        }
        return {
          pid: toNumber(match[1]),
          ppid: toNumber(match[2]),
          state: match[3] ?? "",
          command: redactSecrets(match[4] ?? "")
        };
      })
      .filter((process): process is PaneProcessInfo => process !== null)
      .slice(0, 30);
  } catch {
    return [];
  }
}

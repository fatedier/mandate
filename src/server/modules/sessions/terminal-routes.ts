import type { Hono } from "hono";
import {
  API_ROUTES,
  SSE_EVENTS,
  TERMINAL_IMAGE_MAX_BYTES,
  type NewTerminalResponse,
  type SessionDto,
  type TerminalImageResponse,
  type TerminalPinsResponse,
  type TerminalRestoreHintDismissResponse,
  type TerminalRestoreHintDto,
  type TerminalsResponse,
  type TmuxRestoreRequest,
  type TmuxRestoreResponse,
  type TmuxSnapshotCreateResponse,
  type TmuxSnapshotsResponse
} from "../../../shared/api-contracts.js";
import { errorText } from "../../../shared/error-text.js";
import { isRecord } from "../../../shared/guards.js";
import { INVALID_JSON, readJsonBody } from "../../platform/http/json-body.js";
import { tmuxLivePanes, type TmuxClient } from "../../platform/tmux/tmux.js";
import type { RawTmuxState } from "../../platform/tmux/tmux-types.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import type { SessionService } from "./session-service.js";
import { saveTerminalImage, TerminalImageError } from "./terminal-images.js";
import type { TerminalPinStore } from "./terminal-pins-store.js";
import type { TmuxRestoreService } from "./tmux-restore-service.js";
import type { TmuxSnapshotCollector } from "./tmux-snapshot-collector.js";
import type { TmuxSnapshotStore } from "./tmux-snapshot-store.js";

export interface TerminalSnapshotsDeps {
  store: TmuxSnapshotStore;
  collector: TmuxSnapshotCollector;
  restoreService: TmuxRestoreService;
}

export interface TerminalRoutesDeps {
  sessions: SessionService;
  pins: TerminalPinStore;
  sse: Pick<AgentSseEmitter, "emit">;
  /** Data directory where temporary terminal images are written. */
  dataDir?: string;
  /** Asked which panes are live before pins are judged gone: the last poll
   *  can be seconds old, or empty because its listing failed. */
  tmuxClient: TmuxClient;
  /** The last tmux poll: the panes a user can see in All, and pin. */
  getRawState: () => RawTmuxState | null;
  /** A new shell in Mandate's shells session. */
  openShell: () => Promise<{ paneId: string; pid: number }>;
  /** Polls tmux now, so the new shell is in the state the next reads see. */
  refreshState: () => Promise<void>;
  /** Optional tmux snapshot & passive-hint restore subsystem. */
  snapshots?: TerminalSnapshotsDeps;
}

function attachRestoreHints(sessions: SessionDto[], hints: readonly TerminalRestoreHintDto[]): SessionDto[] {
  if (hints.length === 0) return sessions;
  const byKey = new Map<string, TerminalRestoreHintDto>();
  for (const hint of hints) {
    byKey.set(`${hint.paneId}:${hint.pid}`, hint);
  }
  return sessions.map((session) => ({
    ...session,
    windows: session.windows.map((win) => ({
      ...win,
      panes: win.panes.map((pane) => {
        const hint = byKey.get(`${pane.paneId}:${pane.pid}`);
        return hint ? { ...pane, restoreHint: hint } : pane;
      })
    }))
  }));
}

export function mountTerminalRoutes(app: Hono, deps: TerminalRoutesDeps): void {
  const polled = () => deps.getRawState()?.panes.map((p) => ({ paneId: p.paneId, pid: Number(p.panePid) })) ?? null;
  const changed = () => deps.sse.emit(SSE_EVENTS.terminalPinsChanged, {});

  app.get(API_ROUTES.terminals, async (c) => {
    // Judged against tmux as asked below: a pin made while it answers stays.
    const before = deps.pins.list();
    const [sessions, live] = await Promise.all([
      deps.sessions.listSessions(),
      tmuxLivePanes(deps.tmuxClient)
    ]);
    if (live && deps.pins.dropMissing(live, before) > 0) changed();
    const hints = deps.snapshots ? deps.snapshots.store.listActiveRestoreHints() : [];
    return c.json({ sessions: attachRestoreHints(sessions, hints), pins: deps.pins.list() } satisfies TerminalsResponse);
  });

  app.get(API_ROUTES.terminalSnapshots, (c) => {
    if (!deps.snapshots) {
      return c.json({
        snapshots: [],
        selected: null,
        frozen: false,
        lastCapturedAt: null
      } satisfies TmuxSnapshotsResponse);
    }
    const { store, collector } = deps.snapshots;
    const snapshots = store.listSummaries(20);
    const idParam = c.req.query("id")?.trim();
    const selected = idParam ? store.getById(idParam) : store.getLatest();
    if (idParam && !selected) {
      return c.json({ error: "snapshot not found" } satisfies TmuxSnapshotsResponse, 404);
    }
    return c.json({
      snapshots,
      selected,
      frozen: collector.isFrozen(),
      lastCapturedAt: collector.getLastCapturedAt()
    } satisfies TmuxSnapshotsResponse);
  });

  app.post(API_ROUTES.terminalSnapshots, async (c) => {
    if (!deps.snapshots) {
      return c.json({ error: "tmux snapshots unavailable" } satisfies TmuxSnapshotCreateResponse, 503);
    }
    try {
      await deps.refreshState().catch(() => {});
      const raw = deps.getRawState();
      if (!raw) {
        return c.json({ snapshot: null, message: "No tmux state available yet." } satisfies TmuxSnapshotCreateResponse);
      }
      const saved = await deps.snapshots.collector.captureNow(raw);
      return c.json({
        snapshot: saved,
        ...(saved ? {} : { message: "No live tmux sessions to snapshot." })
      } satisfies TmuxSnapshotCreateResponse);
    } catch (err: unknown) {
      return c.json({ error: errorText(err, "Could not capture tmux snapshot.") } satisfies TmuxSnapshotCreateResponse, 500);
    }
  });

  app.post(API_ROUTES.terminalSnapshotsRestore, async (c) => {
    if (!deps.snapshots) {
      return c.json({ error: "tmux restore unavailable" } satisfies TmuxRestoreResponse, 503);
    }
    const body = await readJsonBody(c);
    if (body === INVALID_JSON || (body !== null && !isRecord(body))) {
      return c.json({ error: "invalid JSON" } satisfies TmuxRestoreResponse, 400);
    }
    const reqBody = (body ?? {}) as Record<string, unknown>;
    const request: TmuxRestoreRequest = {};
    if (typeof reqBody.snapshotId === "string" && reqBody.snapshotId.trim()) {
      request.snapshotId = reqBody.snapshotId.trim();
    }
    if (Array.isArray(reqBody.sessionNames)) {
      if (!reqBody.sessionNames.every((item) => typeof item === "string")) {
        return c.json({ error: "sessionNames must be an array of strings" } satisfies TmuxRestoreResponse, 400);
      }
      request.sessionNames = reqBody.sessionNames;
    }
    if (typeof reqBody.banner === "boolean") {
      request.banner = reqBody.banner;
    }
    try {
      const result = await deps.snapshots.restoreService.restore(request);
      await deps.refreshState().catch(() => {});
      changed();
      return c.json({ result } satisfies TmuxRestoreResponse);
    } catch (err: unknown) {
      const msg = errorText(err, "Could not restore tmux sessions.");
      const status = /not found|No saved tmux snapshots/i.test(msg) ? 404 : 500;
      return c.json({ error: msg } satisfies TmuxRestoreResponse, status);
    }
  });

  app.delete(API_ROUTES.terminalRestoreHint, (c) => {
    if (!deps.snapshots) {
      return c.json({ ok: true } satisfies TerminalRestoreHintDismissResponse);
    }
    const paneId = c.req.param("paneId");
    const pidQuery = c.req.query("pid");
    const pid = pidQuery && /^\d+$/.test(pidQuery) ? Number(pidQuery) : undefined;
    deps.snapshots.store.dismissRestoreHint(paneId, pid);
    changed();
    return c.json({ ok: true } satisfies TerminalRestoreHintDismissResponse);
  });

  app.post(API_ROUTES.terminals, async (c) => {
    let shell: { paneId: string; pid: number };
    try {
      shell = await deps.openShell();
    } catch (err: unknown) {
      return c.json({ error: errorText(err, "could not open a shell") } satisfies NewTerminalResponse, 500);
    }
    await deps.refreshState().catch(() => {});
    return c.json(shell satisfies NewTerminalResponse);
  });

  app.post(API_ROUTES.terminalImages, async (c) => {
    if (!deps.dataDir) {
      return c.json({ error: "terminal image upload is unavailable" } satisfies TerminalImageResponse, 503);
    }
    const contentLengthHeader = c.req.header("content-length");
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > TERMINAL_IMAGE_MAX_BYTES) {
        return c.json(
          { error: `Image exceeds ${Math.round(TERMINAL_IMAGE_MAX_BYTES / (1024 * 1024))} MB limit.` } satisfies TerminalImageResponse,
          413
        );
      }
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedBody(c.req.raw, TERMINAL_IMAGE_MAX_BYTES);
    } catch (err: unknown) {
      if (err instanceof TerminalImageError) {
        return c.json({ error: err.message } satisfies TerminalImageResponse, err.status);
      }
      return c.json({ error: "Could not read image body." } satisfies TerminalImageResponse, 400);
    }
    try {
      const saved = await saveTerminalImage({ bytes, dataDir: deps.dataDir });
      return c.json(saved satisfies TerminalImageResponse);
    } catch (err: unknown) {
      if (err instanceof TerminalImageError) {
        return c.json({ error: err.message } satisfies TerminalImageResponse, err.status);
      }
      return c.json({ error: errorText(err, "Could not save image.") } satisfies TerminalImageResponse, 500);
    }
  });

  app.post(API_ROUTES.terminalPins, async (c) => {
    const body = await readJsonBody(c);
    if (body === INVALID_JSON || !isRecord(body)) return c.json({ error: "invalid JSON" } satisfies TerminalPinsResponse, 400);
    const { paneId, pid } = body;
    if (typeof paneId !== "string" || typeof pid !== "number") {
      return c.json({ error: "paneId must be a string and pid a number" } satisfies TerminalPinsResponse, 400);
    }
    if (!polled()?.some((p) => p.paneId === paneId && p.pid === pid)) {
      return c.json({ error: "pane not found" } satisfies TerminalPinsResponse, 404);
    }
    if (deps.pins.add(paneId, pid)) changed();
    return c.json({ pins: deps.pins.list() } satisfies TerminalPinsResponse);
  });

  app.put(API_ROUTES.terminalPinsOrder, async (c) => {
    const body = await readJsonBody(c);
    if (body === INVALID_JSON || !isRecord(body)) return c.json({ error: "invalid JSON" } satisfies TerminalPinsResponse, 400);
    const order = body.pins;
    if (!Array.isArray(order) || !order.every((p) => isRecord(p) && typeof p.paneId === "string" && typeof p.pid === "number")) {
      return c.json({ error: "pins must be a list of { paneId, pid }" } satisfies TerminalPinsResponse, 400);
    }
    if (deps.pins.reorder(order as Array<{ paneId: string; pid: number }>)) changed();
    return c.json({ pins: deps.pins.list() } satisfies TerminalPinsResponse);
  });

  app.delete(API_ROUTES.terminalPin, (c) => {
    if (!deps.pins.remove(c.req.param("paneId"))) return c.json({ error: "pin not found" } satisfies TerminalPinsResponse, 404);
    changed();
    return c.json({ pins: deps.pins.list() } satisfies TerminalPinsResponse);
  });
}

async function readBoundedBody(req: Request, maxBytes: number): Promise<Uint8Array> {
  const stream = req.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TerminalImageError(413, `Image exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

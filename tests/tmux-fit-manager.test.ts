import { expect, test } from "bun:test";
import type { WSContext } from "hono/ws";
import type { CommandResult, CommandRunner } from "../src/server/platform/process/command-runner.js";
import { TmuxFitManager } from "../src/server/runtime/runtimes/tmux-fit-manager.js";
import { TMUX_FIELD_SEP } from "../src/server/runtime/runtimes/tmux-runtime-constants.js";

const SEP = TMUX_FIELD_SEP;
const ok = (stdout = ""): CommandResult => ({ status: 0, signal: null, stdout, stderr: "" });

/** A tmux with one window @1 of two panes, %1 active, answering what the
 *  fit manager asks; `windowSize` is the window's own window-size option
 *  ("" when it has none), `clients` the list-clients lines. */
function scriptedTmux(opts: { windowSize?: string; clients?: () => string[] } = {}) {
  const calls: string[][] = [];
  let zoomed = false;
  let width = 160;
  let height = 44;
  let activePane = "%1";
  const runner: CommandRunner = {
    async run(_command, args) {
      calls.push(args);
      const [sub] = args;
      const fmt = args.at(-1) ?? "";
      if (sub === "display-message" && fmt === "#{window_zoomed_flag} #{pane_id}") return ok(`${zoomed ? 1 : 0} ${activePane}\n`);
      if (sub === "display-message" && fmt === `#{pane_width}${SEP}#{pane_height}`) return ok(`96${SEP}43\n`);
      if (sub === "display-message" && fmt.includes("#{pane_active}")) {
        const target = args[args.indexOf("-t") + 1] ?? "%1";
        const paneW = zoomed ? width : Math.floor(width / 2);
        return ok(["@1", zoomed ? "1" : "0", "2", target === activePane ? "1" : "0", String(width), String(height), String(paneW), String(height)].join(SEP) + "\n");
      }
      if (sub === "display-message") {
        const paneW = zoomed ? width : Math.floor(width / 2);
        return ok(["@1", "a1b2,160x44,0,0{96x44,0,0,1,63x44,97,0,2}", zoomed ? "1" : "0", String(width), String(height), "2", String(paneW), String(height)].join(SEP) + "\n");
      }
      if (sub === "list-panes") return ok([`%1${SEP}${activePane === "%1" ? 1 : 0}`, `%2${SEP}${activePane === "%2" ? 1 : 0}`].join("\n") + "\n");
      if (sub === "show-options") return ok(opts.windowSize ? `${opts.windowSize}\n` : "");
      if (sub === "list-clients") return ok((opts.clients?.() ?? []).join("\n") + "\n");
      if (sub === "select-pane") activePane = args[args.indexOf("-t") + 1] ?? activePane;
      if (sub === "resize-pane" && args.includes("-Z")) zoomed = !zoomed;
      if (sub === "resize-window") {
        width = Number(args[args.indexOf("-x") + 1] ?? width);
        height = Number(args[args.indexOf("-y") + 1] ?? height);
      }
      return ok();
    }
  };
  return {
    client: { socketArgs: [], runner },
    calls,
    externalChange(next: { zoomed?: boolean; width?: number; height?: number; activePane?: string }) {
      if (next.zoomed !== undefined) zoomed = next.zoomed;
      if (next.width !== undefined) width = next.width;
      if (next.height !== undefined) height = next.height;
      if (next.activePane !== undefined) activePane = next.activePane;
    },
    state: () => ({ zoomed, width, height, activePane })
  };
}

const ws = (name: string) => ({ name }) as unknown as WSContext;
const size = { cols: 47, rows: 36 };
const client = (control: 0 | 1, windowId: string, activitySeconds: number) => [String(control), windowId, String(activitySeconds)].join(SEP);

test("a resume with no terminal used since takes the window back as last used: a terminal used after that, though before the resume, still takes it", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 990)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const phone = ws("phone");
  await fits.applyFit("%1", phone, size, { auto: true });
  await fits.releaseClient(phone, true, 0);
  now = 1_005_000;
  const back = ws("phone, back");
  expect(await fits.applyFit("%1", back, size, { auto: true, resume: true })).toEqual({ type: "fit", size });
  // A key on the desk after the phone's last use (1 000 s), before the resume (1 005 s).
  clients[0] = client(0, "@1", 1_003);
  expect(await fits.yieldToActiveClients()).toEqual([{ ws: back, paneId: "%1", size: { cols: 96, rows: 43 } }]);
});

test("resizeForClient is a no-op when geometry matches the active lease size", async () => {
  const tmux = scriptedTmux();
  const changed: string[] = [];
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, onWindowChanged: (id) => changed.push(id) });
  const viewer = ws("laptop");
  await fits.applyFit("%1", viewer, size);
  const callsAfterFit = tmux.calls.length;
  const changesAfterFit = changed.length;

  expect(await fits.resizeForClient(viewer, "%1", { cols: size.cols, rows: size.rows })).toBe(false);
  expect(tmux.calls.slice(callsAfterFit)).toEqual([]);
  expect(changed.length).toBe(changesAfterFit);

  expect(await fits.resizeForClient(viewer, "%1", { cols: 100, rows: 40 })).toBe(true);
  expect(tmux.calls.slice(callsAfterFit)).toContainEqual(["resize-window", "-t", "@1", "-x", "100", "-y", "40"]);
  expect(changed.length).toBe(changesAfterFit + 1);
});

test("applyFit with ifHeld updates Auto mode on an active lease with zero tmux calls and never steals another viewer's window", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 999)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const v1 = ws("v1");
  const v2 = ws("v2");
  await fits.applyFit("%1", v1, size, { auto: false });

  // Updating v1 from This screen -> Auto while held runs zero tmux commands and enables yield.
  const callsBefore = tmux.calls.length;
  expect(await fits.applyFit("%1", v1, size, { auto: true, ifHeld: true })).toEqual({ type: "fit", size, kept: true });
  expect(tmux.calls.length).toBe(callsBefore);
  now = 1_002_000;
  clients[0] = client(0, "@1", 1_001);
  expect(await fits.yieldToActiveClients()).toEqual([{ ws: v1, paneId: "%1", size: { cols: 96, rows: 43 } }]);

  // Once v2 holds the window, an ifHeld update from v1 (unclaimed) is a no-op and never steals v2's lease.
  await fits.applyFit("%2", v2, { cols: 100, rows: 30 }, { auto: false });
  const callsAfterV2 = tmux.calls.length;
  expect(await fits.applyFit("%1", v1, size, { auto: true, ifHeld: true })).toBeNull();
  expect(tmux.calls.length).toBe(callsAfterV2);
  expect(fits.hasClientLease(v2, "%2")).toBe(true);
  expect(fits.hasClientLease(v1, "%1")).toBe(false);

  // If v1 was pushed into lease.previous (taken by v2 in the same window) on This screen,
  // switching both to Auto via ifHeld updates v1's previous claim without stealing v2 so desktop yield works.
  await fits.releaseClient(v2, true, 0);
  await fits.applyFit("%1", v1, size, { auto: false });
  await fits.applyFit("%2", v2, { cols: 100, rows: 30 }, { auto: false });
  await fits.applyFit("%2", v2, { cols: 100, rows: 30 }, { auto: true, keep: true });
  const callsBeforePrev = tmux.calls.length;
  expect(await fits.applyFit("%1", v1, size, { auto: true, ifHeld: true })).toEqual({ type: "fit", size, kept: true });
  expect(tmux.calls.length).toBe(callsBeforePrev);
  expect(fits.hasClientLease(v2, "%2")).toBe(true);
  now = 1_005_000;
  clients[0] = client(0, "@1", 1_004);
  expect(await fits.yieldToActiveClients()).toEqual([
    { ws: v2, paneId: "%2", size: { cols: 96, rows: 43 } },
    { ws: v1, paneId: "%1", size: { cols: 96, rows: 43 } }
  ]);
});

test("a dormant co-holder on the same pane does not block a visible Auto viewer's reconnect", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 990)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const hidden = ws("hidden");
  const visible = ws("visible");
  const visibleReconnect = ws("visible-reconnect");

  await fits.applyFit("%1", hidden, size, { auto: true });
  await fits.applyFit("%1", visible, size, { auto: true });
  await fits.applyFit("%1", hidden, size, { auto: true, ifHeld: true, dormant: true });

  // Visible viewer disconnects while dormant co-holder stays in lease.clients.
  await fits.releaseClient(visible, true, 0);
  expect(fits.hasClientLease(hidden, "%1")).toBe(true);

  // Visible viewer reconnects on Auto: admitted without given-back.
  now = 1_001_000;
  const resumed = await fits.applyFit("%1", visibleReconnect, size, { auto: true, resume: true });
  expect(resumed).toEqual({ type: "fit", size, unchanged: true });
  expect(fits.hasClientLease(visibleReconnect, "%1")).toBe(true);
});

test("releasing the last visible co-holder returns a contested window to a visible previous claimant", async () => {
  const tmux = scriptedTmux();
  const taken: Array<{ ws: WSContext; paneId: string }> = [];
  const returned: Array<{ ws: WSContext; paneId: string }> = [];
  const fits = new TmuxFitManager({
    tmuxClient: tmux.client,
    restoreDelayMs: 0,
    onFitTaken: (viewer, paneId) => taken.push({ ws: viewer, paneId }),
    onFitReturned: (viewer, paneId) => returned.push({ ws: viewer, paneId })
  });
  const viewer1 = ws("viewer1");
  const viewer2Visible = ws("viewer2-visible");
  const viewer2Hidden = ws("viewer2-hidden");

  await fits.applyFit("%1", viewer1, size, { auto: true });
  await fits.applyFit("%2", viewer2Visible, { cols: 100, rows: 30 }, { auto: true });
  await fits.applyFit("%2", viewer2Hidden, { cols: 100, rows: 30 }, { auto: true });
  await fits.applyFit("%2", viewer2Hidden, { cols: 100, rows: 30 }, { auto: true, ifHeld: true, dormant: true });

  // Visible co-holder disconnects while dormant co-holder remains: @1 returns to visible viewer 1.
  await fits.releaseClient(viewer2Visible, true, 0);
  expect(taken).toEqual([
    { ws: viewer1, paneId: "%1" },
    { ws: viewer2Hidden, paneId: "%2" }
  ]);
  expect(returned).toEqual([{ ws: viewer1, paneId: "%1" }]);
  expect(fits.hasClientLease(viewer1, "%1")).toBe(true);
  expect(fits.hasClientLease(viewer2Hidden, "%2")).toBe(false);
  expect(tmux.state()).toEqual({ zoomed: true, width: size.cols, height: size.rows, activePane: "%1" });
});

test("a hidden co-holder whose shared lease was resized by another viewer bypasses kept on return so it repaints without resizing tmux", async () => {
  const tmux = scriptedTmux();
  const fits = new TmuxFitManager({ tmuxClient: tmux.client });
  const tabA = ws("tabA");
  const tabB = ws("tabB");

  // Tab A fits %1 at 80x24 and hides; co-holder B resizes %1 to 80x30.
  await fits.applyFit("%1", tabA, { cols: 80, rows: 24 }, { auto: false });
  await fits.applyFit("%1", tabA, { cols: 80, rows: 24 }, { auto: false, ifHeld: true, dormant: true });
  await fits.applyFit("%1", tabB, { cols: 80, rows: 30 }, { auto: false });

  // Tab A returns at 80x30 (matching tmux's current size): must return unchanged
  // (not kept) so TmuxRuntime sends an authoritative repaint without resizing tmux.
  const beforeReturn = tmux.calls.length;
  const result = await fits.applyFit("%1", tabA, { cols: 80, rows: 30 }, { keep: true, revalidate: true, auto: false });
  expect(result).toEqual({ type: "fit", size: { cols: 80, rows: 30 }, unchanged: true });
  expect(tmux.calls.slice(beforeReturn).some((c) => c[0] === "resize-window" || c[0] === "resize-pane")).toBe(false);

  // Subsequent return with no intervening resize takes the zero-repaint kept path again.
  const again = await fits.applyFit("%1", tabA, { cols: 80, rows: 30 }, { keep: true, revalidate: true, auto: false });
  expect(again).toEqual({ type: "fit", size: { cols: 80, rows: 30 }, kept: true });

  // External tmux drift repaired back to 80x30 by tab B also marks hidden tab A stale
  // so tab A repaints on return even though the cached lease size stayed 80x30.
  await fits.applyFit("%1", tabA, { cols: 80, rows: 30 }, { auto: false, ifHeld: true, dormant: true });
  tmux.externalChange({ zoomed: false, width: 60, height: 20 });
  await fits.applyFit("%1", tabB, { cols: 80, rows: 30 }, { keep: true, revalidate: true, auto: false });
  const afterRepair = await fits.applyFit("%1", tabA, { cols: 80, rows: 30 }, { keep: true, revalidate: true, auto: false });
  expect(afterRepair).toEqual({ type: "fit", size: { cols: 80, rows: 30 }, unchanged: true });
});

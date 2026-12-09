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

test("a window given back takes its size from tmux again: its own window-size option, which resizing set, is unset", async () => {
  const tmux = scriptedTmux();
  const fits = new TmuxFitManager({ tmuxClient: tmux.client });
  const viewer = ws("phone");
  await fits.applyFit("%1", viewer, size);
  await fits.releaseClient(viewer, true, 0);
  const restoreFrom = tmux.calls.findIndex((c, i) => i > 0 && c[0] === "resize-window" && c.includes("160"));
  expect(restoreFrom).toBeGreaterThan(0);
  expect(tmux.calls.slice(restoreFrom)).toContainEqual(["set-option", "-w", "-u", "-t", "@1", "window-size"]);
});

test("a window that had its own window-size option gets that one back", async () => {
  const tmux = scriptedTmux({ windowSize: "largest" });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client });
  const viewer = ws("phone");
  await fits.applyFit("%1", viewer, size);
  await fits.releaseClient(viewer, true, 0);
  expect(tmux.calls).toContainEqual(["set-option", "-w", "-t", "@1", "window-size", "largest"]);
  expect(tmux.calls).not.toContainEqual(["set-option", "-w", "-u", "-t", "@1", "window-size"]);
});

test("a window held for Auto goes back to the terminal on it that was used since: given back as it was, its holder named", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 999)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const viewer = ws("phone");
  await fits.applyFit("%1", viewer, size, { auto: true });
  // Its activity before the fit was asked for: the phone is the latest.
  expect(await fits.yieldToActiveClients()).toEqual([]);
  expect(fits.hasClientLease(viewer, "%1")).toBe(true);
  // A key pressed on the desk's terminal after.
  now = 1_003_000;
  clients[0] = client(0, "@1", 1_002);
  // Named with the pane's size as given back, for its view to take before
  // anything is painted for it.
  expect(await fits.yieldToActiveClients()).toEqual([{ ws: viewer, paneId: "%1", size: { cols: 96, rows: 43 } }]);
  expect(fits.hasClientLease(viewer, "%1")).toBe(false);
  expect(tmux.calls).toContainEqual(["set-option", "-w", "-u", "-t", "@1", "window-size"]);
});

test("used again after the desk's key, the web keeps the window", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 1_001)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const viewer = ws("phone");
  await fits.applyFit("%1", viewer, size, { auto: true });
  now = 1_002_000;
  await fits.applyFit("%1", viewer, size, { auto: true, keep: true });
  expect(await fits.yieldToActiveClients()).toEqual([]);
  // Asked again at its size (a tap, the page shown again): the same.
  clients[0] = client(0, "@1", 1_003);
  now = 1_004_000;
  await fits.applyFit("%1", viewer, size, { auto: true, keep: true });
  expect(await fits.yieldToActiveClients()).toEqual([]);
});

test("only a terminal showing that window counts, never a control client, and only for viewers on Auto", async () => {
  let now = 1_000_000;
  const clients = [client(1, "@1", 5_000), client(0, "@7", 5_000)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const auto = ws("phone");
  await fits.applyFit("%1", auto, size, { auto: true });
  now = 1_001_000;
  expect(await fits.yieldToActiveClients()).toEqual([]);
  // Held for "This screen": the desk's key does not take it.
  const screen = ws("laptop");
  await fits.applyFit("%1", screen, size);
  clients.push(client(0, "@1", 5_000));
  expect(await fits.yieldToActiveClients()).toEqual([]);
  expect(fits.hasClientLease(screen, "%1")).toBe(true);
});

test("with no window held for Auto, tmux is not asked about its clients", async () => {
  const tmux = scriptedTmux({ clients: () => [client(0, "@1", 9_999_999)] });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client });
  await fits.applyFit("%1", ws("laptop"), size);
  await fits.yieldToActiveClients();
  expect(tmux.calls.some((c) => c[0] === "list-clients")).toBe(false);
});

test("the holders of a window given back are named before tmux is asked to change it, so their output can stop first", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 999)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const viewer = ws("phone");
  await fits.applyFit("%1", viewer, size, { auto: true });
  now = 1_003_000;
  clients[0] = client(0, "@1", 1_002);
  let callsWhenNamed = -1;
  const named: unknown[] = [];
  await fits.yieldToActiveClients((holders, paneId) => { callsWhenNamed = tmux.calls.length; named.push(holders, paneId); });
  expect(named).toEqual([[viewer], "%1"]);
  // Nothing restored yet when they were named: the restore's layout and option come after.
  const restoring = (c: string[]) => c[0] === "select-layout" || c[0] === "set-option";
  expect(tmux.calls.slice(0, callsWhenNamed).filter(restoring)).toEqual([]);
  expect(tmux.calls.slice(callsWhenNamed).filter(restoring).length).toBeGreaterThan(0);
});

test("a window given back to an Auto viewer another pane's viewer took it from keeps that viewer's own last use, not the moment it came back", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 999)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const phone = ws("phone");
  await fits.applyFit("%1", phone, size, { auto: true });
  now = 1_001_000;
  const laptop = ws("laptop");
  await fits.applyFit("%2", laptop, { cols: 100, rows: 30 }, { auto: true });
  // The desk's terminal used after both asked; then the laptop lets go.
  clients[0] = client(0, "@1", 1_002);
  now = 1_003_000;
  await fits.releaseClient(laptop, true, 0);
  expect(fits.hasClientLease(phone, "%1")).toBe(true);
  // Nobody used the phone since: the desk's key, later, takes it.
  expect(await fits.yieldToActiveClients()).toEqual([{ ws: phone, paneId: "%1", size: { cols: 96, rows: 43 } }]);
});

test("a window two Auto viewers hold for two of its panes (one took it from the other) goes back too, both named with their panes' sizes", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 999)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const phone = ws("phone");
  const laptop = ws("laptop");
  await fits.applyFit("%1", phone, size, { auto: true });
  now = 1_001_000;
  await fits.applyFit("%2", laptop, { cols: 100, rows: 30 }, { auto: true });
  clients[0] = client(0, "@1", 1_002);
  now = 1_003_000;
  const named: Array<[WSContext[], string]> = [];
  expect(await fits.yieldToActiveClients((holders, paneId) => { named.push([holders, paneId]); })).toEqual([
    { ws: laptop, paneId: "%2", size: { cols: 96, rows: 43 } },
    { ws: phone, paneId: "%1", size: { cols: 96, rows: 43 } }
  ]);
  expect(named).toEqual([[[laptop], "%2"], [[phone], "%1"]]);
  expect([fits.hasClientLease(phone, "%1"), fits.hasClientLease(laptop, "%2")]).toEqual([false, false]);
});

test("given back, a resume on Auto (a socket come back) takes nothing and says so; a use takes it again, and resumes then fit", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 999)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const phone = ws("phone");
  await fits.applyFit("%1", phone, size, { auto: true });
  now = 1_003_000;
  clients[0] = client(0, "@1", 1_002);
  await fits.yieldToActiveClients();
  const reopened = ws("phone, its socket back");
  expect(await fits.applyFit("%1", reopened, size, { auto: true, resume: true })).toEqual({ type: "given-back", size: { cols: 96, rows: 43 } });
  expect(fits.hasClientLease(reopened, "%1")).toBe(false);
  // Used: fitted, and the window the web's again.
  now = 1_004_000;
  expect(await fits.applyFit("%1", reopened, size, { auto: true })).toEqual({ type: "fit", size });
  const again = ws("phone, back once more");
  await fits.releaseClient(reopened, true, 0);
  expect(await fits.applyFit("%1", again, size, { auto: true, resume: true })).toEqual({ type: "fit", size });
});

test("a resume after its socket was long gone takes no window a terminal on it used since the web last did, nor one another viewer holds", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 999)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now });
  const phone = ws("phone");
  await fits.applyFit("%1", phone, size, { auto: true });
  // The socket gone past the grace: the window put back as it was.
  await fits.releaseClient(phone, true, 0);
  // The desk's terminal used meanwhile; then the socket back.
  clients[0] = client(0, "@1", 1_002);
  now = 1_005_000;
  const back = ws("phone, back");
  expect(await fits.applyFit("%1", back, size, { auto: true, resume: true })).toEqual({ type: "given-back", size: { cols: 96, rows: 43 } });
  // Another pane's viewer holds it: a resume does not take it either.
  const laptop = ws("laptop");
  await fits.applyFit("%2", laptop, { cols: 100, rows: 30 }, { auto: true });
  clients[0] = client(0, "@1", 999);
  expect((await fits.applyFit("%1", back, size, { auto: true, resume: true }))?.type).toBe("given-back");
  expect(fits.hasClientLease(laptop, "%2")).toBe(true);
});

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

test("a resume with no record of the web's last use (the server started since) takes nothing", async () => {
  const tmux = scriptedTmux({ clients: () => [client(0, "@1", 999)] });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client });
  expect((await fits.applyFit("%1", ws("phone, back"), size, { auto: true, resume: true }))?.type).toBe("given-back");
});

test("a resume within the restore's grace takes the window its socket left, as last used", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 990)];
  const tmux = scriptedTmux({ clients: () => clients });
  const fits = new TmuxFitManager({ tmuxClient: tmux.client, now: () => now, restoreDelayMs: 60_000 });
  const phone = ws("phone");
  await fits.applyFit("%1", phone, size, { auto: true });
  // Gone, the window not put back yet (the grace): nobody holds it.
  await fits.releaseClient(phone);
  now = 1_000_300;
  const back = ws("phone, back");
  expect(await fits.applyFit("%1", back, size, { auto: true, resume: true })).toEqual({ type: "fit", size, unchanged: true });
  // Its last use stays the phone's: a key after it takes the window.
  clients[0] = client(0, "@1", 1_000);
  now = 1_002_000;
  clients[0] = client(0, "@1", 1_001);
  expect((await fits.yieldToActiveClients()).map((y) => y.ws)).toEqual([back]);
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

test("applyFit reports unchanged only when the target pane already fills the window at the requested size", async () => {
  const calls: string[][] = [];
  let displayFields = ["@1", "layout", "0", "80", "24", "1", "80", "24"];
  const runner: CommandRunner = {
    async run(_command, args) {
      calls.push(args);
      const [sub] = args;
      if (sub === "display-message") return ok(displayFields.join(SEP) + "\n");
      if (sub === "list-panes") return ok(`%1${SEP}1\n`);
      if (sub === "show-options") return ok("");
      return ok();
    }
  };
  const fits = new TmuxFitManager({ tmuxClient: { socketArgs: [], runner }, restoreDelayMs: 60_000 });
  const v1 = ws("v1");
  // Single-pane window already at 80x24: unchanged=true, no zoom commands, resize-window runs once to pin manual size.
  expect(await fits.applyFit("%1", v1, { cols: 80, rows: 24 })).toEqual({ type: "fit", size: { cols: 80, rows: 24 }, unchanged: true });
  expect(calls.some((c) => c[0] === "resize-pane" && c.includes("-Z"))).toBe(false);

  // Re-attaching during grace period on the existing unchanged lease skips resize-window too.
  await fits.releaseClient(v1);
  const beforeReconnect = calls.length;
  const v2 = ws("v2");
  expect(await fits.applyFit("%1", v2, { cols: 80, rows: 24 })).toEqual({ type: "fit", size: { cols: 80, rows: 24 }, unchanged: true });
  expect(calls.slice(beforeReconnect).some((c) => c[0] === "resize-window")).toBe(false);

  // Two-pane unzoomed window at 80x24 (pane is 40x24): NOT unchanged because zooming resizes the pane.
  await fits.releaseClient(v2, true, 0);
  displayFields = ["@1", "layout", "0", "80", "24", "2", "40", "24"];
  const v3 = ws("v3");
  expect(await fits.applyFit("%1", v3, { cols: 80, rows: 24 })).toEqual({ type: "fit", size: { cols: 80, rows: 24 } });
});

test("switching fit target pane in the same window captures window state only once", async () => {
  const tmux = scriptedTmux();
  const fits = new TmuxFitManager({ tmuxClient: tmux.client });
  await fits.applyFit("%1", ws("v1"), size);
  const beforeSwitch = tmux.calls.length;
  await fits.applyFit("%2", ws("v2"), { cols: 100, rows: 30 });
  const displayCalls = tmux.calls.slice(beforeSwitch).filter((c) => c[0] === "display-message");
  expect(displayCalls).toHaveLength(1);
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

test("keep:true revalidates retained lease against live tmux: stays kept with zero resize when unchanged, re-zooms and resizes after external native tmux drift", async () => {
  const tmux = scriptedTmux();
  const fits = new TmuxFitManager({ tmuxClient: tmux.client });
  const v1 = ws("v1");
  await fits.applyFit("%1", v1, { cols: 100, rows: 30 }, { auto: false });

  // Unchanged live tmux state with revalidate: 1 read-only display-message, kept:true, zero resize/zoom.
  const beforeUnchanged = tmux.calls.length;
  expect(await fits.applyFit("%1", v1, { cols: 100, rows: 30 }, { keep: true, revalidate: true, auto: false })).toEqual({
    type: "fit",
    size: { cols: 100, rows: 30 },
    kept: true
  });
  expect(tmux.calls.slice(beforeUnchanged).map((c) => c[0])).toEqual(["display-message"]);

  // Native tmux externally unzooms and resizes the window while the tab is hidden.
  tmux.externalChange({ zoomed: false, width: 200, height: 60 });
  const result = await fits.applyFit("%1", v1, { cols: 100, rows: 30 }, { keep: true, revalidate: true, auto: false });
  expect(result).toEqual({ type: "fit", size: { cols: 100, rows: 30 } });
  expect(tmux.state()).toEqual({ zoomed: true, width: 100, height: 30, activePane: "%1" });
});

test("a dormant hidden claim in lease.previous does not take back the window or block the visible Auto tab's reconnect", async () => {
  let now = 1_000_000;
  const clients = [client(0, "@1", 990)];
  const tmux = scriptedTmux({ clients: () => clients });
  const returned: Array<{ ws: WSContext; paneId: string }> = [];
  const fits = new TmuxFitManager({
    tmuxClient: tmux.client,
    now: () => now,
    onFitReturned: (viewer, paneId) => returned.push({ ws: viewer, paneId })
  });
  const tabA = ws("tabA");
  const tabB = ws("tabB");
  const tabBReconnect = ws("tabB-reconnect");

  // Tab A holds @1, then hides behind Tab B in the same window.
  await fits.applyFit("%1", tabA, size, { auto: true });
  await fits.applyFit("%1", tabA, size, { auto: true, ifHeld: true, dormant: true });
  now = 1_001_000;
  await fits.applyFit("%2", tabB, { cols: 100, rows: 30 }, { auto: true });

  // Tab B disconnects and its grace period expires before reconnect:
  // dormant tab A must NOT take @1 back; @1 restores and remembers tab B's use.
  await fits.releaseClient(tabB, true, 0);
  expect(returned).toEqual([]);
  expect(fits.hasClientLease(tabA, "%1")).toBe(false);

  // Tab B reconnects with resume:true, auto:true and cleanly reclaims @1.
  now = 1_002_000;
  const resumed = await fits.applyFit("%2", tabBReconnect, { cols: 100, rows: 30 }, { auto: true, resume: true });
  expect(resumed).toEqual({ type: "fit", size: { cols: 100, rows: 30 } });
  expect(fits.hasClientLease(tabBReconnect, "%2")).toBe(true);
});

test("revalidation after a pane moves to another window restores the abandoned old window before fitting the new one", async () => {
  const calls: string[][] = [];
  const windows: Record<string, { zoomed: boolean; width: number; height: number; activePane: string; panes: string[]; layout: string }> = {
    // @1 starts zoomed on %1 so restoring @1 would toggle zoom on %1's new window if unscoped.
    "@1": { zoomed: true, width: 160, height: 44, activePane: "%1", panes: ["%1", "%2"], layout: "layout1" },
    "@2": { zoomed: false, width: 140, height: 40, activePane: "%3", panes: ["%3"], layout: "layout2" }
  };
  const paneWindow: Record<string, string> = { "%1": "@1", "%2": "@1", "%3": "@2" };
  const runner: CommandRunner = {
    async run(_command, args) {
      calls.push(args);
      const [sub] = args;
      const target = args[args.indexOf("-t") + 1] ?? "";
      const fmt = args.at(-1) ?? "";
      if (sub === "display-message" && fmt === "#{window_zoomed_flag} #{pane_id}") {
        const win = windows[target]!;
        return ok(`${win.zoomed ? 1 : 0} ${win.activePane}\n`);
      }
      if (sub === "display-message" && fmt.includes("#{pane_active}")) {
        const winId = paneWindow[target]!;
        const win = windows[winId]!;
        const paneW = win.zoomed || win.panes.length === 1 ? win.width : Math.floor(win.width / 2);
        return ok([winId, win.zoomed ? "1" : "0", String(win.panes.length), target === win.activePane ? "1" : "0", String(win.width), String(win.height), String(paneW), String(win.height)].join(SEP) + "\n");
      }
      if (sub === "display-message") {
        const winId = paneWindow[target]!;
        const win = windows[winId]!;
        const paneW = win.zoomed || win.panes.length === 1 ? win.width : Math.floor(win.width / 2);
        return ok([winId, win.layout, win.zoomed ? "1" : "0", String(win.width), String(win.height), String(win.panes.length), String(paneW), String(win.height)].join(SEP) + "\n");
      }
      if (sub === "list-panes") {
        const win = windows[target]!;
        return ok(win.panes.map((id) => `${id}${SEP}${win.activePane === id ? 1 : 0}`).join("\n") + "\n");
      }
      if (sub === "show-options") return ok("");
      if (sub === "select-pane") {
        const winId = paneWindow[target]!;
        windows[winId]!.activePane = target;
      }
      if (sub === "resize-pane" && args.includes("-Z")) {
        const winId = paneWindow[target]!;
        windows[winId]!.zoomed = !windows[winId]!.zoomed;
      }
      if (sub === "resize-window") {
        const win = windows[target]!;
        win.width = Number(args[args.indexOf("-x") + 1] ?? win.width);
        win.height = Number(args[args.indexOf("-y") + 1] ?? win.height);
      }
      return ok();
    }
  };
  const fits = new TmuxFitManager({ tmuxClient: { socketArgs: [], runner } });
  const viewer = ws("viewer");
  await fits.applyFit("%1", viewer, { cols: 100, rows: 30 }, { auto: false });
  expect(windows["@1"]!.width).toBe(100);

  // Move %1 out of @1 into @2 detached (`tmux join-pane -d -s %1 -t @2`),
  // so @2 stays unzoomed with %3 still active.
  paneWindow["%1"] = "@2";
  windows["@1"]!.panes = ["%2"];
  windows["@1"]!.activePane = "%2";
  windows["@1"]!.zoomed = false;
  windows["@2"]!.panes = ["%3", "%1"];
  windows["@2"]!.activePane = "%3";

  const beforeReturn = calls.length;
  const result = await fits.applyFit("%1", viewer, { cols: 100, rows: 30 }, { keep: true, revalidate: true, auto: false });
  expect(result).toEqual({ type: "fit", size: { cols: 100, rows: 30 } });
  const returnCalls = calls.slice(beforeReturn);
  // Old window @1 was restored (resized back to 160x44 and window-size unset)
  // without selecting or zooming %1 in its new window @2.
  expect(returnCalls).toContainEqual(["resize-window", "-t", "@1", "-x", "160", "-y", "44"]);
  expect(returnCalls).toContainEqual(["set-option", "-w", "-u", "-t", "@1", "window-size"]);
  // New window @2 is now fitted and zoomed on %1.
  expect(windows["@2"]!.zoomed).toBe(true);
  expect(windows["@2"]!.activePane).toBe("%1");
  expect(windows["@2"]!.width).toBe(100);
  expect(windows["@2"]!.height).toBe(30);
  expect(fits.hasClientLease(viewer, "%1")).toBe(true);

  // Releasing @2 restores @2's true pre-fit state (%3 active, unzoomed, 140x40).
  await fits.releaseClient(viewer, true, 0);
  expect(windows["@2"]).toMatchObject({ zoomed: false, activePane: "%3", width: 140, height: 40 });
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

test("hiding the last visible holder returns a contested window to a visible previous claimant", async () => {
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
  const viewer2 = ws("viewer2");

  // Viewer 1 visibly fits %1; viewer 2 visibly takes @1 for %2.
  await fits.applyFit("%1", viewer1, size, { auto: true });
  await fits.applyFit("%2", viewer2, { cols: 100, rows: 30 }, { auto: true });
  expect(taken).toEqual([{ ws: viewer1, paneId: "%1" }]);
  expect(fits.hasClientLease(viewer2, "%2")).toBe(true);

  // Viewer 2 hides behind another tab: @1 returns to still-visible viewer 1.
  await fits.applyFit("%2", viewer2, { cols: 100, rows: 30 }, { auto: true, ifHeld: true, dormant: true });
  expect(taken).toEqual([
    { ws: viewer1, paneId: "%1" },
    { ws: viewer2, paneId: "%2" }
  ]);
  expect(returned).toEqual([{ ws: viewer1, paneId: "%1" }]);
  expect(fits.hasClientLease(viewer1, "%1")).toBe(true);
  expect(fits.hasClientLease(viewer2, "%2")).toBe(false);
  expect(tmux.state()).toEqual({ zoomed: true, width: size.cols, height: size.rows, activePane: "%1" });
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

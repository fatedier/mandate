import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ToolCallDetails } from "@/routes/window/chat/ToolCallDetails";
import type { DetailLayout } from "@/routes/window/chat/tool-details/blocks";
import { collectToolNames, type ToolNames } from "@/routes/window/chat/tool-details/names";
import { ToolNamesContext } from "@/routes/window/chat/tool-details/names-context";
import type { ToolCallSpec, ToolResultSpec, ToolRunRow } from "@/routes/window/chat/tool-run-summary";
import { useProjectsStore } from "@/store/projects";
import { runCleanups } from "../helpers/cleanup.js";
import { mount, settle, type Mounted } from "../helpers/mount.js";
import { call, dts, headings, section } from "../helpers/tool-details.js";

let view: Mounted | null = null;
afterEach(() => {
  // Unmount before the projects store the details read is reset under it.
  runCleanups();
  view = null;
  useProjectsStore.setState({ projects: [] });
});

/** The names a transcript would give the call under test: before it, a
 *  spawn named pane %4 "dev server" and a worker was created as "IME
 *  input". Run through the real collector, so a call on another pane, or
 *  another lifetime of %4, gets what it would get in a thread. */
function namesFor(row: ToolRunRow): ToolNames {
  const before: ToolCallSpec[] = [
    { toolCallId: "spawn", toolName: "spawn_pane", args: { name: "dev server" } },
    { toolCallId: "create", toolName: "create_worker", args: { name: "Import list" } }
  ];
  const results = new Map<string, ToolResultSpec>([
    ["spawn", { result: { paneId: "%4" } }],
    ["create", { result: { ok: true, workerId: "wkr_1", workerName: "Import list" } }]
  ]);
  if (row.result) results.set(row.call.toolCallId, row.result);
  return collectToolNames([...before, row.call], results);
}

function render(row: ToolRunRow, { layout = "inline" as DetailLayout, names = namesFor(row) } = {}) {
  view = mount(
    <ToolNamesContext.Provider value={names}>
      <ToolCallDetails row={row} layout={layout} />
    </ToolNamesContext.Provider>
  );
  return view.host;
}

const target = (el: ParentNode, label: string) => {
  const line = section(el, label).querySelector('[data-slot="tool-target"]')!;
  return {
    name: line.querySelector('[data-slot="tool-target-name"]')?.textContent ?? null,
    id: line.querySelector('[data-slot="tool-target-id"]')!.textContent,
    note: line.querySelector('[data-slot="tool-target-note"]')?.textContent ?? null
  };
};

// ── send_keys ───────────────────────────────────────────────────────────

test("keys in a form not read are shown as sent", () => {
  const el = render(call("send_keys", { paneId: "%4", args: ["-H", "41", "42"] }, { result: { ok: true } }));
  expect(section(el, "Keys").querySelector('[data-slot="tool-keys"]') === null).toBe(true);
  expect(section(el, "Keys").querySelector("pre")!.textContent).toBe('"-H" "41" "42"');
});

// ── read_pane ───────────────────────────────────────────────────────────

// ── monitor ─────────────────────────────────────────────────────────────

test("a first run that wrote to stderr shows it, and under succeeds a failed one is no longer called not yet", () => {
  const run = "glab api projects/7/jobs/8 --jq .status | grep -q success";
  const warning = "The command exited 1 and wrote to stderr: that may be an error, not \"not yet\".";
  const el = render(call("monitor", { command: { run, every: "1m", wakeWhen: "succeeds" }, note: "Image built" },
    { result: { status: "registered", monitorId: "mon_3", kind: "command", every: "1m", wakeWhen: "succeeds", timeoutAt: "2026-10-05T00:00:00.000Z", exitCode: 1, output: "", stderr: "Unknown flag: --jq", warning } }));
  expect(headings(el)).toEqual(["Command", "When", "Note", "First run", "Stderr", "Result"]);
  expect(section(el, "First run").textContent).toContain("exit 1 · wrote to stderr");
  expect(section(el, "First run").textContent).not.toContain("not yet");
  expect(section(el, "Stderr").querySelector("pre")!.textContent).toBe("Unknown flag: --jq");
  // The server's warning, as it came, with the rest of the result.
  expect(section(el, "Result").textContent).toContain("may be an error");
});

test("a refused command monitor shows why, and the output it judged by", () => {
  const el = render(call("monitor", { command: { run: "gh pr view 123", every: "5m" }, note: "x" },
    { result: { error: "the output changed between two runs 3s apart, so it would wake you on its own", output: "state: OPEN\nupdated 12:00:04" } }));
  expect(headings(el)).toEqual(["Error", "Command", "Output"]);
  expect(section(el, "Error").textContent).toContain("changed between two runs");
  expect(section(el, "Output").querySelector("pre")!.textContent).toBe("state: OPEN\nupdated 12:00:04");
});

test("a command monitor run at an adjusted interval shows the interval it runs at", () => {
  const el = render(call("monitor", { command: { run: "gh pr checks 1", every: "30s" }, note: "x" },
    { result: { status: "registered", monitorId: "mon_4", kind: "command", every: "1m", everyAdjusted: "every 30s is outside 1m..6h; runs every 1m", wakeWhen: "changed", timeoutAt: "2026-10-05T00:00:00.000Z", exitCode: 0, output: "1" } }));
  expect(section(el, "When").textContent).toContain("Every 1m");
  expect(section(el, "When").textContent).not.toContain("30s");
  expect(section(el, "Result").textContent).toContain("runs every 1m");
});

test("a command monitor whose result is not one the view knows falls back to showing it as it came", () => {
  const args = { command: { run: "gh pr checks 1", every: "2m" }, note: "x" };
  const registered = { status: "registered", monitorId: "mon_1", kind: "command", every: "2m", wakeWhen: "changed", timeoutAt: "2026-10-05T00:00:00.000Z", nextRunAt: "2026-10-04T00:02:00.000Z", exitCode: 0, output: "1" };
  // The shape the server sends is drawn by the monitor view: each case below
  // changes one thing about it.
  render(call("monitor", args, { result: registered }));
  expect(view!.host.querySelector('[data-slot="monitor-when"]') !== null).toBe(true);
  view!.unmount();
  const cases: Array<[unknown, string]> = [
    // A status the view does not know, with what it said beside it.
    [{ status: "unexpected", diagnostic: "Unexpected server response" }, "Unexpected server response"],
    // A known status in a shape the view does not draw: an output that is not text, a key it would drop.
    [{ ...registered, output: { lines: ["first line"] } }, "first line"],
    [{ ...registered, advice: "slow command" }, "slow command"],
    [{ error: "refused", output: "x", hint: "print ids only" }, "print ids only"],
    [{ status: "already_satisfied", kind: "command", exitCode: 1, output: "checks pending", note: "x" }, "checks pending"],
    [{ ...registered, wakeWhen: "sometimes" }, "sometimes"],
    [{ ...registered, kind: "pane" }, "pane"]
  ];
  for (const [result, shown] of cases) {
    const el = render(call("monitor", args, { result }));
    // Shown, and by the generic view: none of the monitor view's own parts.
    // (Booleans, not the node: a failing match would print the whole DOM node.)
    expect([shown, el.textContent?.includes(shown), el.querySelector('[data-slot^="monitor-"]') !== null]).toEqual([shown, true, false]);
    view!.unmount();
  }
});

// ── read / write ────────────────────────────────────────────────────────

test("a write's result in either form, naming the path it was asked for, is left out; anything else is shown", () => {
  const el = render(call("write", { path: "/repo/notes.md", content: "a\n" }, { result: "Created /repo/notes.md (2 bytes, 1 line)." }));
  expect(headings(el)).toEqual(["File", "Content"]);
  view!.rerender(<ToolCallDetails row={call("write", { path: "/repo/notes.md", content: "a\n" }, { result: "Overwrote /repo/notes.md (2 bytes, +1 -3 lines)." })} />);
  expect(headings(el)).toEqual(["File", "Content"]);
  view!.rerender(<ToolCallDetails row={call("write", { path: "/repo/notes.md", content: "a\n" }, { result: "Overwrote /repo/notes.md (2 bytes)." })} />);
  expect(headings(el)).toEqual(["File", "Content"]);
  view!.rerender(<ToolCallDetails row={call("write", { path: "/repo/../repo/notes.md", content: "a\n" }, { result: "Created /repo/notes.md (2 bytes, 1 line)." })} />);
  expect(headings(el)).toEqual(["File", "Content", "Output"]);
  view!.rerender(
    <ToolCallDetails row={call("write", { path: "/repo/a.html", content: "x" }, { isError: true, error: "read must be called before overwriting existing file: /repo/a.html" })} />
  );
  expect(headings(el)).toEqual(["File", "Content", "Error"]);
});

// ── targets and markdown in the generic view ────────────────────────────

test("a skill's reference file is shown as it is, tags it contains included", async () => {
  // The file documents prompt syntax; only loading the skill body wraps its result in these.
  const file = "<system-reminder>\nAn example of the wrapper.\n</system-reminder>";
  const legacy = render(call("read_skill_reference", { skill: "prompts", path: "wrapper.md" }, { result: file }));
  await act(async () => { await import("@/components/MarkdownView"); });
  await settle();
  expect(section(legacy, "Output").querySelector('[data-slot="tool-markdown"]')!.textContent).toContain("<system-reminder>");

  const unified = render(call("skill", { action: "read", name: "prompts", path: "wrapper.md" }, { result: file }));
  await settle();
  expect(section(unified, "Output").querySelector('[data-slot="tool-markdown"]')!.textContent).toContain("<system-reminder>");
});

// ── what a view does not draw ───────────────────────────────────────────

test("every view of its own keeps the arguments as sent a tap away", () => {
  const cases: Array<[string, unknown, ToolRunRow["result"], string]> = [
    // -l is plumbing the key chips do not draw.
    ["send_keys", { paneId: "%4", args: ["-l", "ls -la"] }, { result: { ok: true } }, '"-l"'],
    // The 50 lines asked for; the view shows the 3 that came back.
    ["read", { path: "/repo/a.ts", offset: 96, limit: 50 }, { result: "    96\ta\n    97\tb\n    98\tc" }, '"limit": 50'],
    ["read_pane", { paneId: "%4", lines: 40 }, { result: "screen" }, '"lines": 40'],
    ["write", { path: "/repo/a.md", content: "x" }, { result: "Created /repo/a.md (1 byte, 1 line)." }, '"content": "x"'],
    ["bash", { command: "ls", timeout: 5000 }, { result: "exitCode: 0" }, '"timeout": 5000'],
    ["edit", { path: "/repo/a.ts", oldString: "a", newString: "b", replaceAll: false }, { result: "Updated /repo/a.ts (1 replacement)." }, '"replaceAll": false']
  ];
  for (const [tool, args, result, shown] of cases) {
    const el = render(call(tool, args, result));
    const raw = el.querySelector('[data-slot="tool-raw-args"]')!;
    expect(raw.querySelector("pre") === null).toBe(true);
    const button = raw.querySelector("button")!;
    expect(button.textContent).toBe("Show arguments");
    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(raw.querySelector("pre")!.textContent).toBe(JSON.stringify(args, null, 2));
    expect(raw.querySelector("pre")!.textContent).toContain(shown);
    view!.unmount();
  }
});

test("unified panes calls route send_keys and read to their dedicated views and keep other actions generic", () => {
  const keys = render(call("panes", {
    action: "send_keys",
    paneId: "%4",
    args: ["C-c"],
    description: "Stop the dev server",
    lines: null,
    cwd: null
  }, { result: { ok: true } }));
  expect(headings(keys)).toEqual(["Description", "Pane", "Keys"]);
  expect(target(keys, "Pane")).toEqual({ name: "dev server", id: "%4", note: null });
  view!.unmount();

  const read = render(call("panes", {
    action: "read",
    paneId: "%4",
    lines: 80,
    args: null,
    name: null
  }, { result: "$ bun test\npass" }));
  expect(headings(read)).toEqual(["Pane", "Screen"]);
  expect(target(read, "Pane")).toEqual({ name: "dev server", id: "%4", note: "last 80 lines" });
  view!.unmount();

  const killed = render(call("panes", { action: "kill", paneId: "%4" }, { result: { ok: true } }));
  expect(headings(killed)).toEqual(["Pane", "Arguments"]);
  expect(target(killed, "Pane")).toEqual({ name: "dev server", id: "%4", note: null });
  view!.unmount();

  // `spawn` description is pane metadata, not a top-level call Description prose block.
  const spawned = render(call("panes", { action: "spawn", name: "Tests", description: "Runs test suite" }, { result: { paneId: "%9" } }));
  expect(headings(spawned)).toEqual(["Arguments", "Output"]);
  expect(dts(spawned)).toContain("Description");
  view!.unmount();

  // Malformed `panes(send_keys)` falls back cleanly to GenericDetails.
  const bad = render(call("panes", { action: "send_keys", paneId: "%4", args: "Enter" }, { isError: true, error: "validation failed" }));
  expect(headings(bad)).toEqual(["Arguments", "Error"]);
  expect(dts(bad)).toEqual(["Action", "Pane ID", "Args"]);
  view!.unmount();

  // Unified `monitor`: `register` uses MonitorDetails; `list` and `cancel` use GenericDetails.
  const reg = render(call("monitor", { action: "register", pane: { paneId: "%4" }, command: null, monitorId: null, note: "Wait for build" },
    { result: { status: "registered", monitorId: "mon_pane_9", kind: "pane", unchangedFor: "30s", timeoutAt: "2026-10-04T01:00:00.000Z" } }));
  expect(headings(reg)).toEqual(["Pane", "Note", "Output"]);
  expect(target(reg, "Pane")).toEqual({ name: "dev server", id: "%4", note: "quiet for 30s" });
  view!.unmount();

  const list = render(call("monitor", { action: "list" }, { result: { monitors: [] } }));
  expect(headings(list)).toEqual(["Arguments", "Output"]);
  view!.unmount();

  const cancel = render(call("monitor", { action: "cancel", monitorId: "mon_pane_9" }, { result: { ok: true, monitorId: "mon_pane_9" } }));
  expect(headings(cancel)).toEqual(["Arguments", "Output"]);
});

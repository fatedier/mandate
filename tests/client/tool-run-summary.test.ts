import { expect, test } from "bun:test";
import { formatDateTime } from "@/lib/format";
import {
  callDescription, describeCall, describeRun, rowStatus, type CallNames, type ToolRunRow
} from "@/routes/window/chat/tool-run-summary";
const START = "2026-08-02T10:04:00.000Z";

function row(toolName: string, args: unknown, extra: Partial<ToolRunRow> = {}): ToolRunRow {
  return {
    call: { toolCallId: `${toolName}-${JSON.stringify(args).length}`, toolName, args },
    result: { result: "ok", createdAt: "2026-08-02T10:04:00.500Z" },
    isRunning: false,
    startedAt: START,
    ...extra
  };
}

const said = (r: ToolRunRow) => {
  const p = describeCall(r);
  return [p.lead, p.detail, p.detailIsCode ? "code" : "text"];
};

test("a canvas publish is titled from its own result, and never from a failed one", () => {
  const args = { canvasId: "cnv_StUv56WxYzA" };
  const payload = { ok: true, canvasId: "cnv_StUv56WxYzA", title: "Worker report", path: "/canvas/abc" };
  expect(said(row("canvas_publish", args, { result: { result: payload, createdAt: START } })))
    .toEqual(["Published canvas", "Worker report", "text"]);
  // Well-formed apart from the flag, so `ok` is the only thing to reject it on.
  expect(describeCall(row("canvas_publish", args, { result: { result: { ...payload, ok: false }, createdAt: START } })).detail)
    .toBe("");
  // A success-shaped payload on a call that failed.
  expect(describeCall(row("canvas_publish", args, { result: { result: payload, isError: true, error: "read-only", createdAt: START } })).detail)
    .toBe("");
});

test("a bash command that exits non-zero failed, unless it exited 1 with nothing on stderr, or exit 1 is its program's answer", () => {
  const ran = (command: string, exitCode: number | null, stderr = "") =>
    rowStatus(row("bash", { command }, { result: {
      result: exitCode === null ? "stdout:\nok" : `stdout:\nout${stderr ? `\nstderr:\n${stderr}` : ""}\nexitCode: ${exitCode}`,
      createdAt: START
    } }));
  // Exit 1 with nothing on stderr is the usual "no": nothing found, not
  // there, not equal, false. Whatever the line ran.
  expect(ran("ls build/out 2>/dev/null", 1)).toBe("ok");
  // Said on stderr, it is a failure: the case this exists for, and cd's 1
  // before rg ran.
  expect(ran("bun test tests/chat-input.test.tsx", 1, "1 fail")).toBe("error");
  expect(ran("cd /missing && rg pattern .", 1, "cd: /missing: No such file or directory")).toBe("error");
  // A program whose 1 is its answer, alone on the line, whatever its stderr.
  expect(ran("diff a.txt b.txt", 1, "diff: warning")).toBe("ok");
  // Any other code is a failure, quiet or not.
  expect(ran("grep -q x /no/such/file", 2)).toBe("error");
  // Could not start at all, or was killed.
  expect(ran("ls", -1)).toBe("error");
  expect(ran("bun test", 0)).toBe("ok");
  // No exit code to read: nothing to judge by.
  expect(ran("ls", null)).toBe("ok");
  // A result not in the transcript's shape (cut to a preview): stderr cannot
  // be told apart, so a 1 stays a failure unless its program answers with it.
  const preview = (command: string) => rowStatus(row("bash", { command }, { result: { result: "…\nexitCode: 1", createdAt: START } }));
  expect([preview("make lint"), preview("rg x .")]).toEqual(["error", "ok"]);
});

// What a transcript named: the call "named-pane" acted on "dev server", and
// worker wkr_1 is "Import list". Any other call or worker is unnamed.
const SOURCES = new Map<string, ToolRunRow>([
  ["of-pane", { call: { toolCallId: "named-pane", toolName: "read_pane", args: { paneId: "%4" } }, result: { result: "…" }, isRunning: false }],
  ["of-bash", { call: { toolCallId: "b1", toolName: "bash", args: { command: "go doc ./...", description: "Dump the package docs" } }, result: { result: "…" }, isRunning: false }],
  ["of-bare-bash", { call: { toolCallId: "b2", toolName: "bash", args: { command: "go doc ./..." } }, result: { result: "…" }, isRunning: false }],
  ["of-list", { call: { toolCallId: "l1", toolName: "list_panes", args: {} }, result: { result: "…" }, isRunning: false }],
  // A source that is itself a read of a saved output, and one linked back to
  // itself: neither is followed further.
  ["of-read", { call: { toolCallId: "of-pane", toolName: "read", args: { path: "/u/.mandate/tool-output/thr_1/a.txt" } }, result: { result: "…" }, isRunning: false }],
  ["loop", { call: { toolCallId: "loop", toolName: "read", args: { path: "/u/.mandate/tool-output/thr_1/b.txt" } }, result: { result: "…" }, isRunning: false }]
]);
const NAMES: CallNames = {
  pane: (callId) => (callId === "named-pane" ? "dev server" : null),
  worker: (id) => (id === "wkr_1" ? "Import list" : null),
  canvas: (id) => (id === "cnv_1" ? "PR #33" : null),
  savedOutput: (callId) => SOURCES.get(callId) ?? null,
  schedule: (id) => (id === "sch_1" ? "Frost watch" : null),
  task: (id) => (id === "task_1" ? "Check the greenhouse sensor IDs" : null)
};

const on = (toolName: string, args: unknown, result: unknown = { ok: true }, callId = "named-pane"): ToolRunRow => ({
  call: { toolCallId: callId, toolName, args },
  result: { result },
  isRunning: false
});
const worded = (r: ToolRunRow) => {
  const p = describeCall(r, NAMES);
  return [p.lead, p.detail, p.detailIsCode ? "code" : "text"];
};

test("a read of a saved output reads as whose output it is, as that call's own line says it", () => {
  const saved = "/Users/u/.mandate/resources/projects/p1/tool-output/thr_1/4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a.txt";
  const read = (callId: string, path = saved): ToolRunRow => on("read", { path, offset: 401, limit: 400 }, "   401\tx", callId);
  const cases: Array<[ToolRunRow, string[]]> = [
    [read("of-pane"), ["Read saved output of", "dev server", "text"]],
    [read("of-bash"), ["Read saved output of", "Dump the package docs", "text"]],
    [read("of-bare-bash"), ["Read saved output of", "go doc ./...", "code"]],
    // A source whose own line names nothing.
    [read("of-list"), ["Read saved output", "", "text"]],
    [read("of-read"), ["Read saved output", "", "text"]],
    [read("loop"), ["Read saved output", "", "text"]],
    // No source in this transcript (another thread's, a mistyped path): the
    // place such files are saved still says what it is.
    [read("elsewhere"), ["Read saved output", "", "text"]],
    [read("elsewhere", "C:\\Users\\u\\.mandate\\tool-output\\thr_1\\4d5e6f7a.txt"), ["Read saved output", "", "text"]],
    // Only that place: a file merely named so is a file.
    [read("elsewhere", "/repo/tool-output/report.txt"), ["Read", "report.txt", "code"]],
    [read("elsewhere", "/repo/tool-output/a/b/report.txt"), ["Read", "report.txt", "code"]]
  ];
  for (const [row, expected] of cases) expect([row.call.toolCallId, ...worded(row)]).toEqual([row.call.toolCallId, ...expected]);
  const running: ToolRunRow = { ...read("of-pane"), result: null, isRunning: true };
  expect(worded(running)).toEqual(["Reading saved output of", "dev server", "text"]);
  // Without the transcript's names, the place alone.
  expect(describeCall(read("of-pane")).lead).toBe("Read saved output");
});

test("tool summaries handle unknown actions, missing names, and names chosen by the user", () => {
  const cases: Array<[ToolRunRow, string[]]> = [
    // No name of its own: the id it came back with, whatever the
    // transcript called that id before or after.
    [on("spawn_pane", {}, { paneId: "%4" }), ["Opened pane", "%4", "code"]],
    [on("spawn_pane", {}, { error: "no window" }, "unnamed-spawn"), ["Opened a pane", "", "text"]],
    // Invalid or prototype-named actions fall back safely without throwing.
    [on("skill", { action: "constructor", name: "release-steps" }), ["Updated skill", "release-steps", "code"]],
    [on("manage_skill", { action: "constructor", name: "release-steps" }), ["Updated skill", "release-steps", "code"]],
    [on("canvas_read", { canvasId: "cnv_9" }, { canvasId: "cnv_9", title: "Its own title" }), ["Read canvas", "Its own title", "text"]],
    [on("canvas_update", { canvasId: "cnv_1", content: "x" }, { ok: true }), ["Updated canvas", "PR #33", "text"]],
    // A canvas no call titled: nothing, never its opaque id.
    [on("canvas_update", { canvasId: "cnv_9", content: "x" }, { ok: true }), ["Updated canvas", "", "text"]],
    // Renamed when the user moved it on to another task.
    [on("name_thread", { title: "Release 3.22" }, "Renamed this thread \"Release 3.22\" (was \"Release prep\")."), ["Renamed the thread", "Release 3.22", "text"]],
    // A name the user set stays, and the row says whose it kept.
    [on("name_thread", { title: "Release prep" }, "The user named this thread \"Voice redesign\"; it stays.", "users-name"), ["Kept your thread name", "Voice redesign", "text"]],
    [on("name_thread", { title: "Voice redesign" }, "This thread is already named \"Voice redesign\".", "same-name"), ["Thread already named", "Voice redesign", "text"]],
    [on("secrets", { action: "list" }, { dir: "~/.mandate/private/secrets", secrets: [] }), ["Listed secrets", "", "text"]],
    [on("secrets", { action: "ask", name: "deploy-token", for: "deploy", why: "now" }, { asked: true, requestId: "sreq_1", name: "deploy-token" }), ["Asked for secret", "deploy-token", "code"]],
    [on("secrets", { action: "withdraw", name: "deploy-token" }, { withdrawn: true, requestId: "sreq_1", name: "deploy-token", threadId: "thr_1" }), ["Withdrew secret request", "deploy-token", "code"]],
    [on("secrets", { action: "withdraw", requestId: "sreq_1" }, { withdrawn: true, requestId: "sreq_1", name: "deploy-token", threadId: "thr_1" }), ["Withdrew secret request", "deploy-token", "code"]],
    [on("secrets", { action: "withdraw", requestId: "sreq_1" }, { error: "not found" }), ["Withdrew a secret request", "", "text"]],
    [{ call: { toolCallId: "sw1", toolName: "secrets", args: { action: "withdraw", name: "deploy-token" } }, result: null, isRunning: true }, ["Withdrawing secret request", "deploy-token", "code"]],
    [{ call: { toolCallId: "sw2", toolName: "secrets", args: { action: "withdraw", requestId: "sreq_1" } }, result: null, isRunning: true }, ["Withdrawing a secret request", "", "text"]]
  ];
  for (const [r, expected] of cases) expect([r.call.toolName, ...worded(r)]).toEqual([r.call.toolName, ...expected]);
});

test("a worker or canvas id is looked up exactly as written", () => {
  // Padded: the server found no such worker, so the line names none.
  expect(worded(on("get_worker_status", { workerId: " wkr_1" }, { error: "not found" }))).toEqual(["Checked", " wkr_1", "code"]);
  expect(worded(on("canvas_update", { canvasId: "cnv_1 " }, { error: "not found" }))).toEqual(["Updated canvas", "", "text"]);
});

const edited = (id: string, oldString: string, newString: string, result: string, extra: Record<string, unknown> = {}): ToolRunRow => ({
  call: { toolCallId: id, toolName: "edit", args: { path: "/repo/storage.go", oldString, newString, ...extra } },
  result: { result },
  isRunning: false
});
const wrote = (id: string, result: unknown, path = "/repo/design.md", isError = false): ToolRunRow => ({
  call: { toolCallId: id, toolName: "write", args: { path, content: "…" } },
  result: isError ? { isError: true, error: String(result) } : { result },
  isRunning: false
});
const EDIT = edited("e1", "\treturn s.conn.Write(p)", "\ts.batch = append(s.batch, p...)\n\tif len(s.batch) < s.flushAt {\n\t\treturn len(p), nil\n\t}\n\treturn len(p), s.flush()", "Updated /repo/storage.go (1 replacement, +5 -1 lines).");
const OVERWROTE = wrote("w2", "Overwrote /repo/design.md (2048 bytes, +12 -20 lines).");

test("a run's line counts are its calls' summed, and none when no call says", () => {
  expect(describeRun([EDIT, on("bash", { command: "go test ./..." }, "ok"), OVERWROTE]).lines).toEqual({ added: 17, removed: 21 });
  expect(describeRun([on("bash", { command: "go test ./..." }, "ok")]).lines).toBe(null);
  // A change of nothing is still a count.
  expect(describeRun([wrote("w7", "Overwrote /repo/design.md (10 bytes, +0 -0 lines).")]).lines).toEqual({ added: 0, removed: 0 });
});

test("thread and project tools name their target when known, and fall back cleanly when not", () => {
  const withTargets: CallNames = {
    ...NAMES,
    thread: (id) => (id === "thr_1" ? "Release 3.21" : null),
    project: (id) => (id === "proj_1" ? "mandate-demo" : null)
  };
  const phrase = (toolName: string, args: unknown, result: unknown = { ok: true }, isRunning = false) =>
    describeCall({ ...on(toolName, args, isRunning ? null : result), isRunning }, withTargets);

  expect(phrase("threads", { action: "read", threadId: "thr_1" })).toMatchObject({ lead: "Read thread", detail: "Release 3.21" });
  expect(phrase("read_thread", { threadId: "thr_1" })).toMatchObject({ lead: "Read thread", detail: "Release 3.21" });
  expect(phrase("threads", { action: "archive", threadId: "thr_1" })).toMatchObject({ lead: "Archived thread", detail: "Release 3.21" });
  expect(phrase("threads", { action: "send", threadId: "thr_1", text: "go" }, { error: "no" })).toMatchObject({ lead: "Sent to", detail: "Release 3.21" });
  expect(phrase("threads", { action: "send", threadId: "thr_1", text: "go" }, null, true)).toMatchObject({ lead: "Sending to", detail: "Release 3.21" });
  // threads (label) with known title puts the label in the protected tail note so long titles do not clip it.
  expect(phrase("threads", { action: "label", threadId: "thr_1", label: "ops" })).toMatchObject({ lead: "Labelled", detail: "Release 3.21", note: "ops" });
  expect(phrase("threads", { action: "label", threadId: "thr_1", label: "ops", remove: true })).toMatchObject({ lead: "Unlabelled", detail: "Release 3.21", note: "ops" });
  // Unknown thread falls back to generic phrase with label as detail and no duplicate note.
  const unknownLabel = phrase("threads", { action: "label", threadId: "thr_missing", label: "ops" });
  expect(unknownLabel).toMatchObject({ lead: "Labelled a thread", detail: "ops" });
  expect(unknownLabel.note).toBeUndefined();
  // await_stop names a thread or worker target (and falls back to PersonalHandoffDto's threadTitle / workerName), and distinguishes already stopped.
  expect(phrase("await_stop", { threadId: "thr_1" }, { waiting: true })).toMatchObject({ lead: "Waiting on", detail: "Release 3.21" });
  expect(phrase("await_stop", { threadId: "thr_1" }, null, true)).toMatchObject({ lead: "Arming wait on", detail: "Release 3.21" });
  expect(phrase("await_stop", { workerId: "wkr_1" }, { waiting: true })).toMatchObject({ lead: "Waiting on", detail: "Import list" });
  expect(phrase("await_stop", { threadId: "thr_unknown" }, { waiting: true, handoff: { id: "h1", kind: "thread", threadId: "thr_unknown", threadTitle: "From handoff" } })).toMatchObject({ lead: "Waiting on", detail: "From handoff" });
  expect(phrase("await_stop", { workerId: "wkr_unknown" }, { waiting: true, handoff: { id: "h2", kind: "worker", workerId: "wkr_unknown", workerName: "Worker from handoff" } })).toMatchObject({ lead: "Waiting on", detail: "Worker from handoff" });
  expect(phrase("await_stop", { threadId: "thr_1" }, { waiting: false, stopped: "idle" })).toMatchObject({ lead: "Already stopped", detail: "Release 3.21" });
  // projects (archive) and legacy archive_project name the project when known.
  expect(phrase("projects", { action: "archive", projectId: "proj_1" })).toMatchObject({ lead: "Archived project", detail: "mandate-demo" });
  expect(phrase("projects", { action: "archive", projectId: "proj_missing" })).toMatchObject({ lead: "Archived a project", detail: "" });
  expect(phrase("archive_project", { projectId: "proj_1" })).toMatchObject({ lead: "Archived project", detail: "mandate-demo" });
});

test("the unified panes tool phrases every action, keeps description scoped to send_keys, and counts send_keys/read in run tallies", () => {
  const cases: Array<[ToolRunRow, string[]]> = [
    [on("panes", { action: "list" }, { panes: [] }), ["Listed panes", "", "text"]],
    [on("panes", { action: "status", paneId: "%4" }, { status: "running" }), ["Checked", "dev server", "text"]],
    [on("panes", { action: "read", paneId: "%4" }, "screen"), ["Read", "dev server", "text"]],
    [on("panes", { action: "spawn", name: "dev server", description: "Runs Vite" }, { paneId: "%4" }), ["Opened pane", "dev server", "text"]],
    [on("panes", { action: "spawn", description: "Scratch shell" }, { paneId: "%9" }), ["Opened pane", "%9", "code"]],
    [on("panes", { action: "set_metadata", paneId: "%4", name: "Codex" }), ["Renamed a pane to", "Codex", "text"]],
    [on("panes", { action: "set_metadata", paneId: "%4", name: "" }), ["Cleared the name of", "dev server", "text"]],
    // Null name leaves the pane's name untouched and reads as Describing, not Clearing.
    [on("panes", { action: "set_metadata", paneId: "%4", name: null, description: "now watching CI" }), ["Described", "dev server", "text"]],
    [on("panes", { action: "send_keys", paneId: "%4", args: ["C-c"], description: "Stop the dev server" }), ["Sent keys", "Stop the dev server", "text"]],
    [on("panes", { action: "send_keys", paneId: "%4", args: ["-l", "ls"] }), ["Sent keys", '"ls"', "code"]],
    [on("panes", { action: "kill", paneId: "%4" }), ["Closed", "dev server", "text"]],
    [on("panes", {}), ["Used panes", "", "text"]]
  ];
  for (const [r, expected] of cases) expect([r.call.args, ...worded(r)]).toEqual([r.call.args, ...expected]);

  // Only `send_keys` treats `description` as a callDescription.
  expect(callDescription({ toolCallId: "p1", toolName: "panes", args: { action: "send_keys", paneId: "%4", args: ["C-c"], description: "Stop server" } })).toBe("Stop server");
  expect(callDescription({ toolCallId: "p2", toolName: "panes", args: { action: "spawn", description: "Pane metadata description" } })).toBe(null);
  expect(callDescription({ toolCallId: "p3", toolName: "panes", args: { action: "set_metadata", paneId: "%4", description: "Pane metadata description" } })).toBe(null);

  // Tallies count `panes(send_keys)` as work and `panes(read)` as pane reads.
  const rows = [
    on("panes", { action: "read", paneId: "%4" }, "a", "c1"),
    on("panes", { action: "read", paneId: "%4" }, "b", "c2"),
    on("panes", { action: "send_keys", paneId: "%4", args: ["Enter"] }, { ok: true }, "c3"),
    on("panes", { action: "list" }, { panes: [] }, "c4")
  ];
  expect(describeRun(rows, NAMES).tally).toEqual({ clauses: ["Sent keys once"], unnamed: 3 });
  expect(describeRun([rows[0]!, rows[1]!, rows[3]!], NAMES).tally)
    .toEqual({ clauses: ["Read panes 2 times", "used 1 tool"], unnamed: 0 });
});

test("the unified monitor tool handles register, list, and cancel phrases, descriptions, and tallies", () => {
  const CI = "gh pr checks 123";
  const regPane = on("monitor", { action: "register", pane: { paneId: "%4" }, note: "build" }, { status: "registered", kind: "pane", monitorId: "mon_p1" });
  const regCmd = on("monitor", { action: "register", command: { run: CI, every: "5m", description: "CI checks on PR 123" }, note: "ci" }, { status: "registered", kind: "command", monitorId: "mon_c1" }, "m1");
  const list = on("monitor", { action: "list" }, { monitors: [] }, "m2");
  const cancel = on("monitor", { action: "cancel", monitorId: "mon_c1" }, { ok: true }, "m3");

  expect(worded(regPane)).toEqual(["Watched", "dev server", "text"]);
  expect(worded(regCmd)).toEqual(["Monitored", "CI checks on PR 123", "text"]);
  expect(worded(list)).toEqual(["Listed monitors", "", "text"]);
  expect(worded(cancel)).toEqual(["Cancelled a monitor", "", "text"]);
  expect(worded({ ...list, result: null, isRunning: true })).toEqual(["Listing monitors", "", "text"]);
  expect(worded({ ...cancel, result: null, isRunning: true })).toEqual(["Cancelling a monitor", "", "text"]);

  expect(callDescription(regCmd.call)).toBe("CI checks on PR 123");
  expect(callDescription({ toolCallId: "m4", toolName: "monitor", args: { action: "list", command: { description: "stray" } } })).toBe(null);

  expect(describeRun([regPane, regCmd, list, cancel], NAMES).tally)
    .toEqual({ clauses: ["Watched a pane", "monitored a command", "used 2 tools"], unnamed: 0 });
});

test("the unified alarms tool phrases schedule, list, and cancel in past and present tense", () => {
  const fireAt = "2026-08-02T11:30:00.000Z";
  const scheduled = on("alarms", { action: "schedule", when: "30m", note: "check build" }, { alarmId: "alm_1", fireAt });
  const runningSchedule: ToolRunRow = { call: { toolCallId: "a1", toolName: "alarms", args: { action: "schedule", when: "30m", note: "x" } }, result: null, isRunning: true };
  const listed = on("alarms", { action: "list" }, { alarms: [] });
  const cancelled = on("alarms", { action: "cancel", alarmId: "alm_1" }, { ok: true, status: "canceled" });
  const alreadyFired = on("alarms", { action: "cancel", alarmId: "alm_2" }, { ok: true, status: "fired" });

  expect(worded(scheduled)).toEqual(["Scheduled a wake for", formatDateTime(fireAt), "text"]);
  expect(worded(runningSchedule)).toEqual(["Scheduling a wake", "", "text"]);
  expect(worded(listed)).toEqual(["Listed alarms", "", "text"]);
  expect(worded({ ...listed, result: null, isRunning: true })).toEqual(["Listing alarms", "", "text"]);
  expect(worded(cancelled)).toEqual(["Cancelled an alarm", "", "text"]);
  expect(worded(alreadyFired)).toEqual(["Alarm had already fired", "", "text"]);
  expect(worded(on("alarms", {}))).toEqual(["Updated alarms", "", "text"]);
});

test("the mcp tool phrases list_servers, list_tools, and call in past and present tense and tallies MCP calls", () => {
  const listServers = on("mcp", { action: "list_servers" }, { servers: [] });
  const listTools = on("mcp", { action: "list_tools", server: "github" }, { server: "github", tools: [] });
  const callTool = on("mcp", { action: "call", server: "github", tool: "search_issues" }, "ok");

  expect(worded(listServers)).toEqual(["Listed MCP servers", "", "text"]);
  expect(worded({ ...listServers, result: null, isRunning: true })).toEqual(["Listing MCP servers", "", "text"]);
  expect(worded(listTools)).toEqual(["Listed MCP tools", "github", "code"]);
  expect(worded({ ...listTools, result: null, isRunning: true })).toEqual(["Listing MCP tools", "github", "code"]);
  expect(worded(callTool)).toEqual(["Called MCP", "github/search_issues", "code"]);
  expect(worded({ ...callTool, result: null, isRunning: true })).toEqual(["Calling MCP", "github/search_issues", "code"]);
  expect(describeRun([listTools, callTool], NAMES).tally).toEqual({ clauses: ["Called 2 MCP tools"], unnamed: 0 });
});

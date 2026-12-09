import { expect, test } from "bun:test";
import { formatDateTime } from "@/lib/format";
import {
  bashExitNote,
  callDescription,
  describeCall,
  describeRun,
  lineChanges,
  rowElapsedMs,
  rowStatus,
  answeringProgram,
  slowDuration,
  type CallNames,
  type ToolRunRow
} from "@/routes/window/chat/tool-run-summary";
import { toolKind } from "@/routes/window/chat/tool-kind";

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

test("bash reads as the model's description when it wrote one, else as the command", () => {
  expect(said(row("bash", { command: "bun test tests/a.test.ts", description: "Run the composer tests" })))
    .toEqual(["Ran", "Run the composer tests", "text"]);
  expect(said(row("bash", { command: "git status --short" }))).toEqual(["Ran", "git status --short", "code"]);
  // A blank description is no description.
  expect(said(row("bash", { command: "ls", description: "  " }))).toEqual(["Ran", "ls", "code"]);
});

test("send_keys reads as its description, else as the keys pressed", () => {
  expect(said(row("send_keys", { paneId: "%4", args: ["C-c"], description: "Stop the dev server" })))
    .toEqual(["Sent keys", "Stop the dev server", "text"]);
  // Without one, what was typed (quoted, as tmux runs it together) and
  // pressed; -l is how, not what.
  expect(said(row("send_keys", { paneId: "%4", args: ["-l", "bun run dev --port 4180"] })))
    .toEqual(["Sent keys", '"bun run dev --port 4180"', "code"]);
  expect(said(row("send_keys", { paneId: "%4", args: ["bun run dev", "Enter"] })))
    .toEqual(["Sent keys", '"bun run dev" Enter', "code"]);
  expect(said(row("send_keys", { paneId: "%4", args: ["ls", "-la", "Enter"] })))
    .toEqual(["Sent keys", '"ls-la" Enter', "code"]);
  // An option not read: the args as sent.
  expect(said(row("send_keys", { paneId: "%4", args: ["-N", "3", "Up"] })))
    .toEqual(["Sent keys", "-N 3 Up", "code"]);
});

test("a description on any other tool is an argument, not the call's purpose", () => {
  // `description` here is what the memory is being searched for.
  const p = describeCall(row("memory_recall_by_description", { description: "how the pill rule works", limit: 8 }));
  expect([p.lead, p.leadIsToolName]).toEqual(["memory_recall_by_description", true]);
  expect(p.detail).toContain("description=how the pill rule works");
});

test("file tools read as a verb and the file's name", () => {
  expect(said(row("read", { path: "src/client/routes/window/chat/ChatInput.tsx", offset: 96 })))
    .toEqual(["Read", "ChatInput.tsx", "code"]);
  expect(said(row("edit", { path: "src/a/b.ts", oldString: "x", newString: "y" }))).toEqual(["Edited", "b.ts", "code"]);
  expect(said(row("write", { path: "notes/plan.md", content: "…" }))).toEqual(["Wrote", "plan.md", "code"]);
  // A read of an image reads as any read; the retired view_image is a plain tool.
  const picture = { result: { type: "view_image_result", message: "Viewed image: shots/home.png", image: { type: "image", id: "img-1", name: "home.png", displayPath: "shots/home.png", mediaType: "image/png", data: "AAAA", sizeBytes: 3 } }, createdAt: START };
  expect(said(row("read", { path: "/repo/shots/home.png" }, { result: picture }))).toEqual(["Read", "home.png", "code"]);
  expect(said(row("view_image", { path: "shots/home.png" }))[0]).not.toBe("Viewed");
});

test("a running call reads in the present tense", () => {
  const running = { isRunning: true, result: null };
  expect(said(row("threads", { action: "label", threadId: "thr_1", label: "billing" }, running))).toEqual(["Labelling a thread", "billing", "text"]);
  expect(said(row("threads", { action: "label", threadId: "thr_1", label: "billing", remove: true }, running))).toEqual(["Taking a label off a thread", "billing", "text"]);
  expect(said(row("threads", { action: "rename", threadId: "thr_1", title: "Proxy watch" }, running))).toEqual(["Renaming a thread", "Proxy watch", "text"]);
  expect(said(row("threads", { action: "list" }, running))).toEqual(["Listing threads", "", "text"]);
  expect(said(row("threads", { action: "read", threadId: "thr_1" }, running))).toEqual(["Reading a thread", "", "text"]);
  expect(said(row("threads", { action: "send", newThreadTitle: "Release notes", text: "go" }, running))).toEqual(["Opening a thread", "Release notes", "text"]);
  expect(said(row("threads", { action: "send", threadId: "thr_1", text: "go" }, running))).toEqual(["Sending to a thread", "", "text"]);
  expect(said(row("threads", { action: "archive", threadId: "thr_1" }, running))).toEqual(["Archiving a thread", "", "text"]);
  expect(said(row("bash", { command: "bun run test:e2e", description: "Run the e2e suite" }, running)))
    .toEqual(["Running", "Run the e2e suite", "text"]);
  expect(said(row("read", { path: "a/b.ts" }, running))).toEqual(["Reading", "b.ts", "code"]);
});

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

test("a finished run names the work it did, what it changed first, and counts the other calls", () => {
  const run = [
    row("read", { path: "a.ts" }),
    row("bash", { command: "ls" }),
    row("read", { path: "b.ts" }),
    row("edit", { path: "a.ts" }),
    row("write", { path: "c.ts" }),
    row("send_keys", { paneId: "%1", args: ["C-c"] }),
    row("task_update", { status: "done" })
  ];
  expect(describeRun(run).tally).toEqual({ clauses: ["Edited 2 files", "ran 1 command", "sent keys once", "read 2 files"], unnamed: 1 });
  expect(describeRun(run).phrase).toBe(null);
  expect(describeRun([row("bash", { command: "a" }), row("bash", { command: "b" })]).tally)
    .toEqual({ clauses: ["Ran 2 commands"], unnamed: 0 });
});

test("a run's web searches and page reads are named as work, after reading files", () => {
  const search = (q: string) => row("web_search", { query: q });
  const fetch = (u: string) => row("web_fetch", { url: u });
  expect(describeRun([search("a"), fetch("https://a.test/")]).tally).toEqual({ clauses: ["Searched the web once", "fetched 1 page"], unnamed: 0 });
  expect(describeRun([search("a"), fetch("https://a.test/"), search("b"), fetch("https://b.test/"), fetch("https://c.test/")]).tally)
    .toEqual({ clauses: ["Searched the web 2 times", "fetched 3 pages"], unnamed: 0 });
  expect(describeRun([fetch("https://a.test/"), row("bash", { command: "a" }), search("a"), row("read", { path: "x.ts" }), row("bash", { command: "b" })]).tally)
    .toEqual({ clauses: ["Ran 2 commands", "read 1 file", "searched the web once", "fetched 1 page"], unnamed: 0 });
});

test("a tally names the work in one order, whatever order it was done in", () => {
  const run = [
    on("read", { path: "/repo/a.ts" }, "x", "r1"),
    on("send_keys", { paneId: "%1", args: ["Enter"] }, { ok: true }, "k1"),
    on("bash", { command: "ls" }, "exitCode: 0", "b1"),
    on("edit", { path: "/repo/a.ts", oldString: "a", newString: "b" }, "Updated /repo/a.ts (1 replacement, +1 -1 lines).", "e1"),
    on("write", { path: "/repo/b.ts", content: "x" }, "Created /repo/b.ts (1 byte, 1 line).", "w1")
  ];
  expect(describeRun(run).tally?.clauses).toEqual(["Created 1 file", "edited 1 file", "ran 1 command", "sent keys once", "read 1 file"]);
});

test("the plan, panes and other steps are counted beside work, and said only in a run that did none", () => {
  const run = [
    row("update_plan", { steps: [{ id: 1, status: "in_progress" }] }),
    row("read_plan", {}),
    row("update_plan", { steps: [{ id: 1, status: "done", note: "ok" }] }),
    row("bash", { command: "ls" })
  ];
  expect(describeRun(run).tally).toEqual({ clauses: ["Ran 1 command"], unnamed: 3 });
  // No work: every kind, in the order each first appeared, and nothing left over.
  expect(describeRun([run[2]!, run[1]!, run[0]!]).tally).toEqual({ clauses: ["Updated the plan 2 times", "read a plan"], unnamed: 0 });
  expect(describeRun([run[1]!, run[1]!]).tally).toEqual({ clauses: ["Read plans 2 times"], unnamed: 0 });
});

test("a single call's run reads as that call", () => {
  const summary = describeRun([row("bash", { command: "ls", description: "List the files" })]);
  expect([summary.phrase?.lead, summary.phrase?.detail, summary.tally, summary.count]).toEqual(["Ran", "List the files", null, 1]);
});

test("a run in progress reads as the step it is on", () => {
  const summary = describeRun([
    row("read", { path: "a.ts" }),
    row("bash", { command: "bun run test:e2e", description: "Run the e2e suite" }, { isRunning: true, result: null })
  ]);
  expect([summary.running, summary.phrase?.lead, summary.phrase?.detail, summary.tally, summary.count])
    .toEqual([true, "Running", "Run the e2e suite", null, 2]);
});

test("failures are counted; a call with no result is not one", () => {
  const summary = describeRun([
    row("bash", { command: "a" }, { result: { error: "exit 1", isError: true, createdAt: START } }),
    row("bash", { command: "b" }, { result: null }),
    row("bash", { command: "c" })
  ]);
  expect(summary.failed).toBe(1);
});

test("a call's duration is known only from a real start to a real finish", () => {
  const at = (createdAt: string | undefined, extra: Partial<ToolRunRow> = {}) =>
    rowElapsedMs(row("bash", { command: "x" }, { result: createdAt === undefined ? { result: "" } : { result: "", createdAt }, ...extra }));
  expect(at("2026-08-02T10:09:12.000Z")).toBe(312_000);
  expect(at(undefined)).toBeNull();
  expect(at("not-a-date")).toBeNull();
  expect(at("2026-08-02T10:03:59.000Z")).toBeNull();
  expect(at("2026-08-02T10:04:02.000Z", { startedAt: "not-a-date" })).toBeNull();
  expect(at("2026-08-02T10:09:12.000Z", { startedAt: undefined })).toBeNull();
  // Still flagged running though its result landed: no duration from a stale start.
  expect(at("2026-08-02T10:09:12.000Z", { isRunning: true })).toBeNull();
});

test("a duration is printed only from one second up", () => {
  expect(slowDuration(999)).toBeNull();
  expect(slowDuration(1000)).toEqual({ ms: 1000, label: "1.0s" });
  expect(slowDuration(312_000)?.label).toBe("5m 12s");
  expect(slowDuration(null)).toBeNull();
});

test("a tool named after an Object.prototype member is just another tool", () => {
  // The model names the tool; a hallucinated `constructor` must not crash the
  // transcript by finding something on the prototype.
  const summary = describeRun([
    row("constructor", { a: 1 }, { result: { error: "unknown tool", isError: true, createdAt: START } }),
    row("toString", { b: 2 })
  ]);
  expect(summary.tally).toEqual({ clauses: ["Used 2 tools"], unnamed: 0 });
  expect(summary.failed).toBe(1);
});

test("a tool that reports failure in its result has failed", () => {
  // send_keys answers a stale pane with `{ error }` rather than throwing, so the
  // call is not flagged isError; the line must still say it failed.
  const stale = row("send_keys", { paneId: "%4", args: ["C-c"] }, { result: { result: { error: "pane %4 is not in this worker" }, createdAt: START } });
  const fine = row("send_keys", { paneId: "%4", args: ["C-c"] }, { result: { result: { ok: true }, createdAt: START } });
  // An `error` beside `ok: true` is a detail of a success, not a failure.
  const okWithNote = row("task_update", { status: "done" }, { result: { result: { ok: true, error: "retried once" }, createdAt: START } });
  expect([rowStatus(stale), rowStatus(fine), rowStatus(okWithNote)]).toEqual(["error", "ok", "ok"]);
  expect(describeRun([stale, fine]).failed).toBe(1);
  // A bash command that exits non-zero is not a failed call: grep finding nothing exits 1.
  expect(rowStatus(row("bash", { command: "grep x y" }, { result: { result: "stdout:\n\nexitCode: 1", createdAt: START } }))).toBe("ok");
});

test("a bash command that exits non-zero failed, unless it exited 1 with nothing on stderr, or exit 1 is its program's answer", () => {
  const ran = (command: string, exitCode: number | null, stderr = "") =>
    rowStatus(row("bash", { command }, { result: {
      result: exitCode === null ? "stdout:\nok" : `stdout:\nout${stderr ? `\nstderr:\n${stderr}` : ""}\nexitCode: ${exitCode}`,
      createdAt: START
    } }));
  // Exit 1 with nothing on stderr is the usual "no": nothing found, not
  // there, not equal, false. Whatever the line ran.
  expect(ran("grep -q no-such-text /dev/null", 1)).toBe("ok");
  expect(ran("cd src && grep -rn Enter .", 1)).toBe("ok");
  expect(ran("ls build/out 2>/dev/null", 1)).toBe("ok");
  expect(ran("which rustc", 1)).toBe("ok");
  expect(ran("false", 1)).toBe("ok");
  // Said on stderr, it is a failure: the case this exists for, and cd's 1
  // before rg ran.
  expect(ran("bun test tests/chat-input.test.tsx", 1, "1 fail")).toBe("error");
  expect(ran("cd /missing && rg pattern .", 1, "cd: /missing: No such file or directory")).toBe("error");
  expect(ran("python3 check.py", 1, "Traceback (most recent call last):")).toBe("error");
  // A program whose 1 is its answer, alone on the line, whatever its stderr.
  expect(ran("diff a.txt b.txt", 1, "diff: warning")).toBe("ok");
  // Any other code is a failure, quiet or not.
  expect(ran("grep -q x /no/such/file", 2)).toBe("error");
  expect(ran("curl -fsS http://127.0.0.1:9/", 7)).toBe("error");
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

test("only a single pipeline names the program whose exit status it reports", () => {
  expect(answeringProgram("grep x f | sort")).toBe("sort");
  expect(answeringProgram("FOO=1 LANG=C /usr/bin/grep x y")).toBe("grep");
  // A `|` or `&&` inside a quoted pattern splits nothing.
  expect(answeringProgram(`grep -E "a|b" file`)).toBe("grep");
  expect(answeringProgram("rg 'x|y' src")).toBe("rg");
  expect(answeringProgram(`grep "a && b" file`)).toBe("grep");
  // A trailing separator is not a list.
  expect(answeringProgram("rg missing .;")).toBe("rg");
  // A list can end on any of its commands' status, so it names none.
  expect(answeringProgram("cd src && grep -rn Enter .")).toBeNull();
  expect(answeringProgram("make || true")).toBeNull();
  expect(answeringProgram("cd a; rg x")).toBeNull();
  expect(answeringProgram("")).toBeNull();
});

test("only a bash call has an exit to note, however another tool's output ends", () => {
  const ending = (toolName: string, text: string): ToolRunRow =>
    ({ call: { toolCallId: "x", toolName, args: {} }, result: { result: text }, isRunning: false });
  // A pane read can end on the same words, printed by whatever ran there.
  expect(bashExitNote(ending("read_pane", "$ ./run.sh\nexitCode: 3"))).toBe(null);
  expect(bashExitNote(ending("bash", "stdout:\nx\nexitCode: 3"))).toBe("exit 3");
  expect(bashExitNote(ending("bash", "exitCode: -1"))).toBe("exit -1");
  expect(bashExitNote(ending("bash", "exitCode: 0"))).toBe(null);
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

test("every tool in use reads as what it did, in words", () => {
  const cases: Array<[ToolRunRow, string[]]> = [
    [on("read_pane", { paneId: "%4" }, "screen"), ["Read", "dev server", "text"]],
    [on("kill_pane", { paneId: "%4" }), ["Closed", "dev server", "text"]],
    [on("set_pane_metadata", { paneId: "%4", name: "dev server (4180)" }), ["Renamed a pane to", "dev server (4180)", "text"]],
    [on("set_pane_metadata", { paneId: "%4", name: "" }), ["Cleared the name of", "dev server", "text"]],
    [on("set_pane_metadata", { paneId: "%4", description: "now watching CI" }), ["Described", "dev server", "text"]],
    [on("pane_status", { paneId: "%4" }, { status: "running" }), ["Checked", "dev server", "text"]],
    [on("spawn_pane", { name: "dev server" }, { paneId: "%4" }), ["Opened pane", "dev server", "text"]],
    // No name of its own: the id it came back with, whatever the
    // transcript called that id before or after.
    [on("spawn_pane", {}, { paneId: "%4" }), ["Opened pane", "%4", "code"]],
    [on("spawn_pane", {}, { error: "no window" }, "unnamed-spawn"), ["Opened a pane", "", "text"]],
    [on("list_panes", {}, { panes: [] }), ["Listed panes", "", "text"]],
    [on("skill", { name: "tmux-pane" }, "# doc"), ["Loaded skill", "tmux-pane", "code"]],
    [on("skill", { action: "read", name: "tmux-pane" }, "# doc"), ["Loaded skill", "tmux-pane", "code"]],
    [on("skill", { action: "read", name: "canvas-design", path: "craft.md" }, "# doc"), ["Read skill reference", "craft.md", "code"]],
    [on("skill", { action: "patch", name: "release-steps", reason: "x" }), ["Updated skill", "release-steps", "code"]],
    [on("skill", { action: "rewrite", name: "release-steps", reason: "x" }), ["Updated skill", "release-steps", "code"]],
    [on("skill", { action: "revert", name: "release-steps", reason: "x" }), ["Reverted skill", "release-steps", "code"]],
    [on("skill", { action: "archive", name: "release-steps", reason: "x" }), ["Archived skill", "release-steps", "code"]],
    [on("skill", { action: "restore", name: "release-steps", reason: "x" }), ["Restored skill", "release-steps", "code"]],
    [on("skill", { action: "move", name: "release-steps", scope: "bakery", reason: "x" }), ["Moved skill", "release-steps to bakery", "text"]],
    [on("skill", { action: "review", thread: "cert renewal", focus: "x" }, "Requested."), ["Requested a skill review of", "cert renewal", "text"]],
    // Invalid or prototype-named actions fall back safely without throwing.
    [on("skill", { action: "constructor", name: "release-steps" }), ["Updated skill", "release-steps", "code"]],
    [on("skill", { action: "toString", name: "release-steps" }), ["Updated skill", "release-steps", "code"]],
    [on("skill", { action: "__proto__", name: "release-steps" }), ["Updated skill", "release-steps", "code"]],
    [on("manage_skill", { action: "constructor", name: "release-steps" }), ["Updated skill", "release-steps", "code"]],
    [on("update_skill", { name: "release-steps", action: "edit", reason: "x" }), ["Updated skill", "release-steps", "code"]],
    [on("request_skill_review", { thread: "cert renewal", focus: "x" }, "Requested."), ["Requested a skill review of", "cert renewal", "text"]],
    // The tool that took its place reads the same; older conversations keep
    // update_skill's rows above.
    [on("manage_skill", { name: "release-steps", action: "patch", reason: "x" }), ["Updated skill", "release-steps", "code"]],
    [on("manage_skill", { name: "release-steps", action: "rewrite", reason: "x" }), ["Updated skill", "release-steps", "code"]],
    [on("manage_skill", { name: "release-steps", action: "revert", reason: "x" }), ["Reverted skill", "release-steps", "code"]],
    [on("manage_skill", { name: "release-steps", action: "archive", reason: "x" }), ["Archived skill", "release-steps", "code"]],
    [on("manage_skill", { name: "release-steps", action: "restore", reason: "x" }), ["Restored skill", "release-steps", "code"]],
    [on("manage_skill", { name: "release-steps", action: "move", scope: "bakery", reason: "x" }), ["Moved skill", "release-steps to bakery", "text"]],
    [on("update_skill", { name: "release-steps", action: "move", scope: "bakery", reason: "x" }), ["Moved skill", "release-steps to bakery", "text"]],
    [on("read_skill_reference", { skill: "canvas", path: "anti-ai-slop.md" }, "# doc"), ["Read skill reference", "anti-ai-slop.md", "code"]],
    [on("memory", { action: "search", query: "project-2 evict" }, { memories: [] }), ["Searched memory for", "project-2 evict", "text"]],
    [on("memory", { action: "remember", content: "Prefer bash" }, { memory: {} }), ["Remembered", "Prefer bash", "text"]],
    [on("memory", { action: "update", id: "mem_1", content: "Prefer bash" }, { memory: {} }), ["Updated a memory", "Prefer bash", "text"]],
    [on("memory", { action: "read", target: "project", id: "none", project: "project-1" }, { brief: "b" }), ["Read the memory of", "project-1", "text"]],
    [on("memory", { action: "read", target: "user", project: "__unused__" }, { brief: "b" }), ["Read the user brief", "", "text"]],
    [on("memory", { action: "read", target: "memory", id: "mem_1", project: "project-1" }, { memory: {} }), ["Read a memory", "", "text"]],
    [on("memory", { action: "forget", id: "mem_1" }), ["Forgot a memory", "", "text"]],
    [on("memory_search", { query: "project-2 evict" }, { memories: [] }), ["Searched memory for", "project-2 evict", "text"]],
    [on("memory_remember", { content: "Prefer bash" }, { memory: {} }), ["Remembered", "Prefer bash", "text"]],
    [on("memory_update", { id: "mem_1", content: "Prefer bash" }, { memory: {} }), ["Updated a memory", "Prefer bash", "text"]],
    // By target: the other fields may hold placeholders.
    [on("memory_read", { target: "project", id: "none", project: "project-1" }, { brief: "b" }), ["Read the memory of", "project-1", "text"]],
    [on("memory_read", { target: "user", project: "__unused__" }, { brief: "b" }), ["Read the user brief", "", "text"]],
    [on("memory_read", { target: "memory", id: "mem_1", project: "project-1" }, { memory: {} }), ["Read a memory", "", "text"]],
    [on("memory_forget", { id: "mem_1" }), ["Forgot a memory", "", "text"]],
    [on("update_plan", { steps: [{ id: 5, status: "done", note: "ok" }] }, "Plan updated: #5 done (5 of 8 done)"), ["Updated the plan", "", "text"]],
    [on("read_plan", {}, "Plan: 5 of 8 done"), ["Read the plan", "", "text"]],
    [on("read_plan", { workerId: "wkr_1" }, "Plan: 5 of 8 done"), ["Read the plan of", "Import list", "text"]],
    [on("dismiss_work_item", { id: "wi_1", reason: "Merged" }), ["Cleared the worker's flag", "Merged", "text"]],
    [on("canvas_create", { title: "PR #33" }, { ok: true, canvasId: "cnv_1", title: "PR #33", path: "/canvas/cnv_1" }), ["Created canvas", "PR #33", "text"]],
    [on("canvas_update", { canvasId: "cnv_1", title: "New title" }, { ok: true, canvasId: "cnv_1", path: "/canvas/cnv_1", title: "New title" }), ["Updated canvas", "New title", "text"]],
    [on("canvas_outline", { canvasId: "cnv_1" }, { blocks: [] }), ["Outlined canvas", "PR #33", "text"]],
    [on("canvas_read", { canvasId: "cnv_9" }, { canvasId: "cnv_9", title: "Its own title" }), ["Read canvas", "Its own title", "text"]],
    [on("canvas_update", { canvasId: "cnv_1", content: "x" }, { ok: true }), ["Updated canvas", "PR #33", "text"]],
    // A canvas no call titled: nothing, never its opaque id.
    [on("canvas_update", { canvasId: "cnv_9", content: "x" }, { ok: true }), ["Updated canvas", "", "text"]],
    [on("message_worker", { workerId: "wkr_1", message: "Sync" }, { status: "started" }), ["Messaged", "Import list", "text"]],
    [on("message_worker", { workerId: "wkr_9", message: "Sync" }, { status: "started" }), ["Messaged", "wkr_9", "code"]],
    [on("workers", { action: "read", workerId: "wkr_1" }, { messages: [] }), ["Read the thread of", "Import list", "text"]],
    [on("workers", { action: "status", workerId: "wkr_1" }, { worker: {} }), ["Checked", "Import list", "text"]],
    [on("workers", { action: "archive", workerId: "wkr_1" }), ["Archived", "Import list", "text"]],
    [on("workers", { action: "restore", workerId: "wkr_1" }), ["Restored", "Import list", "text"]],
    [on("workers", { action: "create", name: "Import list" }, { ok: true, workerId: "wkr_1" }), ["Created worker", "Import list", "text"]],
    [on("workers", { action: "list" }, { workers: [] }), ["Listed workers", "", "text"]],
    [on("read_worker_thread", { workerId: "wkr_1" }, { messages: [] }), ["Read the thread of", "Import list", "text"]],
    [on("get_worker_status", { workerId: "wkr_1" }, { worker: {} }), ["Checked", "Import list", "text"]],
    [on("archive_worker", { workerId: "wkr_1" }), ["Archived", "Import list", "text"]],
    [on("restore_worker", { workerId: "wkr_1" }), ["Restored", "Import list", "text"]],
    [on("create_worker", { name: "Import list" }, { ok: true, workerId: "wkr_1" }), ["Created worker", "Import list", "text"]],
    [on("list_workers", {}, { workers: [] }), ["Listed workers", "", "text"]],
    [on("projects", { action: "create", name: "project-2" }), ["Created project", "project-2", "text"]],
    [on("projects", { action: "list" }, { projects: [] }), ["Listed projects", "", "text"]],
    [on("projects", { action: "archive", projectId: "p1" }), ["Archived a project", "", "text"]],
    [on("create_project", { name: "project-2" }), ["Created project", "project-2", "text"]],
    [on("list_projects", {}, { projects: [] }), ["Listed projects", "", "text"]],
    [on("archive_project", { projectId: "p1" }), ["Archived a project", "", "text"]],
    // When it fires, as the server worked it out, read in the viewer's time;
    // `when` itself comes in too many forms to read on the client.
    [on("schedule_wake", { when: "3m", note: "x" }, { alarmId: "alm_1", fireAt: "2026-09-09T16:13:00.000Z" }), ["Scheduled a wake for", formatDateTime("2026-09-09T16:13:00.000Z"), "text"]],
    [on("schedule_wake", { when: "2026-09-27", note: "x" }, { alarmId: "alm_1", fireAt: "2026-09-27T00:00:00.000Z" }), ["Scheduled a wake for", formatDateTime("2026-09-27T00:00:00.000Z"), "text"]],
    [on("schedule_wake", { when: "tomorrow", note: "x" }, { error: "invalid when" }), ["Scheduled a wake", "", "text"]],
    [on("cancel_alarm", { alarmId: "alm_1" }, { ok: true, alarmId: "alm_1", status: "canceled" }), ["Cancelled an alarm", "", "text"]],
    // Already fired: ok, but nothing was cancelled.
    [on("cancel_alarm", { alarmId: "alm_1" }, { ok: true, alarmId: "alm_1", status: "fired" }), ["Alarm had already fired", "", "text"]],
    [on("list_my_alarms", {}, { alarms: [] }), ["Listed alarms", "", "text"]],
    [on("monitor", { pane: { paneId: "%4", quietFor: "30s" }, note: "build" }, { status: "registered", kind: "pane" }), ["Watched", "dev server", "text"]],
    [on("list_my_monitors", {}, { monitors: [] }), ["Listed monitors", "", "text"]],
    [on("cancel_monitor", { monitorId: "mon_1" }, { ok: true, monitorId: "mon_1" }), ["Cancelled a monitor", "", "text"]],
    [on("chat_history_search", { query: "canvas id" }, { results: [] }), ["Searched history for", "canvas id", "text"]],
    [on("chat_history_read", { handle: "hist_1" }, { messages: [] }), ["Read history", "", "text"]],
    [on("end_sweep", { reason: "Nothing to push" }, { ended: true }), ["Ended the sweep", "Nothing to push", "text"]],
    [on("canvas_remove_section", { canvasId: "cnv_1", index: 2, expectLabel: "Notes" }, { ok: true }), ["Removed a section of canvas", "PR #33", "text"]],
    [on("name_thread", { title: "Release prep" }, "Named this thread \"Release prep\"."), ["Named the thread", "Release prep", "text"]],
    // Renamed when the user moved it on to another task.
    [on("name_thread", { title: "Release 3.22" }, "Renamed this thread \"Release 3.22\" (was \"Release prep\")."), ["Renamed the thread", "Release 3.22", "text"]],
    // A name the user set stays, and the row says whose it kept.
    [on("name_thread", { title: "Release prep" }, "The user named this thread \"Voice redesign\"; it stays.", "users-name"), ["Kept your thread name", "Voice redesign", "text"]],
    [on("name_thread", { title: "Voice redesign" }, "This thread is already named \"Voice redesign\".", "same-name"), ["Thread already named", "Voice redesign", "text"]],
    // Manager's read_thread stays; personal's thread actions go through `threads`.
    [on("read_thread", { threadId: "thr_1" }, { messages: [] }), ["Read a thread", "", "text"]],
    [on("waiting_on_you", {}, { items: [] }), ["Checked what waits on you", "", "text"]],
    [on("message_worker", { workerId: "wkr_1", text: "rebase it" }, { error: "worker archived" }), ["Messaged", "Import list", "text"]],
    [on("await_stop", { threadId: "thr_1" }, { waiting: true }), ["Waiting for it to stop", "", "text"]],
    [on("threads", { action: "list" }, { threads: [] }), ["Listed threads", "", "text"]],
    [on("threads", { action: "read", threadId: "thr_1" }, { messages: [] }), ["Read a thread", "", "text"]],
    [on("threads", { action: "send", newThreadTitle: "Release notes", text: "draft them" }, { error: "no" }), ["Opened a thread", "Release notes", "text"]],
    [on("threads", { action: "send", threadId: "thr_1", text: "draft them" }, { error: "no" }), ["Sent to a thread", "", "text"]],
    [on("threads", { action: "archive", threadId: "thr_1" }, { ok: true, threadId: "thr_1", archivedWorkers: ["Import list"] }), ["Archived a thread", "", "text"]],
    [on("threads", { action: "label", threadId: "thr_1", label: "billing" }, { labels: ["billing"] }), ["Labelled a thread", "billing", "text"]],
    [on("threads", { action: "label", threadId: "thr_1", label: "billing", remove: true }, { labels: [] }), ["Took a label off a thread", "billing", "text"]],
    [on("threads", { action: "rename", threadId: "thr_1", title: "Proxy watch" }, { ok: true, threadId: "thr_1", title: "Proxy watch", previous: "Old" }), ["Renamed a thread", "Proxy watch", "text"]],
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

test("a retired tool's call in an old transcript reads as its name and arguments", () => {
  expect(said(on("task_claim", { taskId: "task_1" }, { ok: true, title: "Diagnose the import list" }))).toEqual(["task_claim", "taskId=task_1", "text"]);
  expect(describeCall(on("watch_window", { paneId: "%4" }, { status: "registered" })).leadIsToolName).toBe(true);
});

test("a pane or worker no one named reads as its id, in code", () => {
  expect(worded(on("read_pane", { paneId: "%9" }, "screen", "other-call"))).toEqual(["Read", "%9", "code"]);
  // With no names at all (outside a transcript), every id is itself.
  expect(said(on("read_pane", { paneId: "%4" }, "screen"))).toEqual(["Read", "%4", "code"]);
  expect(said(on("get_worker_status", { workerId: "wkr_1" }, { worker: {} }))).toEqual(["Checked", "wkr_1", "code"]);
});

test("a call that raised lends the line nothing from its result, as a canvas publish does not", () => {
  const raised: ToolRunRow = {
    call: { toolCallId: "c", toolName: "canvas_read", args: { canvasId: "cnv_9" } },
    result: { isError: true, error: "not found", result: { title: "Its own title" } },
    isRunning: false
  };
  expect(said(raised)).toEqual(["Read canvas", "", "text"]);
});

test("a worker or canvas id is looked up exactly as written", () => {
  // Padded: the server found no such worker, so the line names none.
  expect(worded(on("get_worker_status", { workerId: " wkr_1" }, { error: "not found" }))).toEqual(["Checked", " wkr_1", "code"]);
  expect(worded(on("canvas_update", { canvasId: "cnv_1 " }, { error: "not found" }))).toEqual(["Updated canvas", "", "text"]);
});

test("a call still running reads in the present", () => {
  const running = (r: ToolRunRow): ToolRunRow => ({ ...r, result: null, isRunning: true });
  expect(worded(running(on("read_pane", { paneId: "%4" })))).toEqual(["Reading", "dev server", "text"]);
  expect(worded(running(on("message_worker", { workerId: "wkr_1", message: "Go" })))).toEqual(["Messaging", "Import list", "text"]);
  expect(worded(running(on("memory_search", { query: "x" })))).toEqual(["Searching memory for", "x", "text"]);
  // No fire time yet, so none is claimed; a rename says the name it gives.
  expect(worded(running(on("schedule_wake", { when: "3m", note: "x" })))).toEqual(["Scheduling a wake", "", "text"]);
  expect(worded(running(on("set_pane_metadata", { paneId: "%4", name: "new" })))).toEqual(["Renaming a pane to", "new", "text"]);
});

test("a run of pane reads and pane monitors is said in words when it did no work", () => {
  const rows = [
    on("read_pane", { paneId: "%4" }, "a", "c1"),
    on("read_pane", { paneId: "%4" }, "b", "c2"),
    on("monitor", { pane: { paneId: "%4" } }, { status: "registered", kind: "pane" }, "c3"),
    on("send_keys", { paneId: "%4", args: ["Enter"] }, { ok: true }, "c4"),
    on("list_panes", {}, { panes: [] }, "c5")
  ];
  // Keys sent are the work; the reads, the watch and the pane list are counted.
  expect(describeRun(rows, NAMES).tally).toEqual({ clauses: ["Sent keys once"], unnamed: 4 });
  expect(describeRun([rows[0]!, rows[1]!, rows[2]!, rows[4]!], NAMES).tally)
    .toEqual({ clauses: ["Read panes 2 times", "watched a pane", "used 1 tool"], unnamed: 0 });
  // Two watches of one pane: counted as times, not as two panes.
  const watches = [on("monitor", { pane: { paneId: "%4" } }, {}, "w1"), on("monitor", { pane: { paneId: "%4" } }, {}, "w2")];
  expect(describeRun(watches, NAMES).tally?.clauses).toEqual(["Watched panes 2 times"]);
  expect(describeRun(rows.slice(0, 1), NAMES).phrase?.lead).toBe("Read");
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
const CREATED = wrote("w1", "Created /repo/bench_test.go (4096 bytes, 153 lines).", "/repo/bench_test.go");
const OVERWROTE = wrote("w2", "Overwrote /repo/design.md (2048 bytes, +12 -20 lines).");

test("the lines a call changed are the server's count over the whole file", () => {
  expect(lineChanges(EDIT)).toEqual({ added: 5, removed: 1 });
  // Every occurrence, counted in the file, not the fragment times three.
  expect(lineChanges(edited("e2", "a", "b\nc", "Updated /repo/storage.go (3 replacements, +4 -2 lines).", { replaceAll: true }))).toEqual({ added: 4, removed: 2 });
  // Two lines joined: the fragment ("\n" -> "") alone would say one removed.
  expect(lineChanges(edited("e3", "\n", "", "Updated /repo/storage.go (1 replacement, +1 -2 lines)."))).toEqual({ added: 1, removed: 2 });
  // An edit from before the server counted.
  expect(lineChanges(edited("e4", "a", "b", "Updated /repo/storage.go (1 replacement)."))).toBe(null);
  expect(lineChanges(CREATED)).toEqual({ added: 153, removed: 0 });
  expect(lineChanges(OVERWROTE)).toEqual({ added: 12, removed: 20 });
  // Nothing to say: not counted, from before writes were counted, failed, or
  // a result about another path than the one asked for.
  expect(lineChanges(wrote("w3", "Overwrote /repo/design.md (2048 bytes)."))).toBe(null);
  expect(lineChanges(wrote("w4", "Wrote 2048 bytes to /repo/design.md."))).toBe(null);
  expect(lineChanges(wrote("w5", "read must be called before overwriting existing file: /repo/design.md", "/repo/design.md", true))).toBe(null);
  expect(lineChanges(wrote("w6", "Created /repo/design.md (1 byte, 1 line).", "/repo/../repo/design.md"))).toBe(null);
  expect(lineChanges({ ...EDIT, result: { isError: true, error: "oldString not found" } })).toBe(null);
  expect(lineChanges({ ...EDIT, result: { result: "Updated /repo/other.go (1 replacement, +5 -1 lines)." } })).toBe(null);
  // An error payload that repeats the success text is still an error.
  expect(lineChanges({ ...CREATED, result: { isError: true, result: "Created /repo/bench_test.go (4096 bytes, 153 lines)." } })).toBe(null);
  expect(lineChanges({ ...EDIT, result: { isError: true, result: "Updated /repo/storage.go (1 replacement, +5 -1 lines)." } })).toBe(null);
  expect(lineChanges(on("bash", { command: "go test ./..." }, "ok"))).toBe(null);
});

test("a run's line counts are its calls' summed, and none when no call says", () => {
  expect(describeRun([EDIT, on("bash", { command: "go test ./..." }, "ok"), OVERWROTE]).lines).toEqual({ added: 17, removed: 21 });
  expect(describeRun([on("bash", { command: "go test ./..." }, "ok")]).lines).toBe(null);
  // A change of nothing is still a count.
  expect(describeRun([wrote("w7", "Overwrote /repo/design.md (10 bytes, +0 -0 lines).")]).lines).toEqual({ added: 0, removed: 0 });
});

test("a write that made its file says Created, in its line and in a run's tally", () => {
  expect(worded(CREATED)).toEqual(["Created", "bench_test.go", "code"]);
  expect(worded(OVERWROTE)).toEqual(["Wrote", "design.md", "code"]);
  expect(worded(wrote("w8", "Wrote 2048 bytes to /repo/design.md."))).toEqual(["Wrote", "design.md", "code"]);
  expect(worded({ ...CREATED, result: null, isRunning: true })).toEqual(["Writing", "bench_test.go", "code"]);
  expect(describeRun([CREATED, EDIT, OVERWROTE]).tally).toEqual({ clauses: ["Created 1 file", "edited 2 files"], unnamed: 0 });
  // Made first even when the edit came first.
  expect(describeRun([EDIT, CREATED]).tally?.clauses).toEqual(["Created 1 file", "edited 1 file"]);
});

test("a command monitor's row is its description, else its command", () => {
  const CI = "gh pr checks 123 --json state --jq 'all(.[]; .state != \"PENDING\")' | grep -q true";
  const described = on("monitor", { command: { run: CI, every: "2m", wakeWhen: "succeeds", description: "CI checks on PR 123" }, note: "ci" }, { status: "registered", kind: "command" }, "m1");
  const bare = on("monitor", { command: { run: CI, every: "2m" }, note: "ci" }, { status: "registered", kind: "command" }, "m2");
  // Ended (nothing says it still waits): in the past.
  expect(worded(described)).toEqual(["Monitored", "CI checks on PR 123", "text"]);
  expect(worded(bare)).toEqual(["Monitored", CI, "code"]);
  // Under way, it is monitoring.
  expect(worded({ ...described, result: null, isRunning: true })).toEqual(["Monitoring", "CI checks on PR 123", "text"]);
  // A condition that already held registered nothing: it was a check.
  expect(worded(on("monitor", { command: { run: CI, every: "2m", wakeWhen: "succeeds", description: "CI checks on PR 123" }, note: "ci" }, { status: "already_satisfied", kind: "command" }, "m3")))
    .toEqual(["Checked", "CI checks on PR 123", "text"]);
  // A pane monitor under way.
  expect(worded({ ...on("monitor", { pane: { paneId: "%4" }, note: "x" }), result: null, isRunning: true })).toEqual(["Watching", "dev server", "text"]);
  expect(worded({ ...on("list_my_monitors", {}), result: null, isRunning: true })).toEqual(["Listing monitors", "", "text"]);
});

test("a run counts pane monitors as watched panes and command monitors as monitored commands", () => {
  const rows = [
    on("bash", { command: "gh pr create --fill" }, "exitCode: 0", "b1"),
    on("monitor", { pane: { paneId: "%4" }, note: "x" }, { status: "registered", kind: "pane" }, "p1"),
    on("monitor", { command: { run: "gh pr checks 1", every: "2m" }, note: "x" }, { status: "registered", kind: "command" }, "c1"),
    on("monitor", { command: { run: "gh pr view 1", every: "5m" }, note: "y" }, { status: "registered", kind: "command" }, "c2")
  ];
  expect(describeRun(rows, NAMES).tally).toEqual({ clauses: ["Ran 1 command"], unnamed: 3 });
  expect(describeRun(rows.slice(1), NAMES).tally?.clauses).toEqual(["Watched a pane", "monitored commands 2 times"]);
  expect(describeRun(rows.slice(1, 3), NAMES).tally?.clauses).toEqual(["Watched a pane", "monitored a command"]);
});

// A monitor goes on after its call: its row reads in the present
// while the thread still waits on it, in the past once it fired, timed out or
// was cancelled.
test("a monitor's row reads in the present while the thread still waits on it, in the past once it ended", () => {
  const waitingOn = (...ids: string[]): CallNames => ({ ...NAMES, monitorPending: (id) => ids.includes(id) });
  const pane = on("monitor", { pane: { paneId: "%4", quietFor: "45s" }, note: "review" }, { status: "registered", kind: "pane", monitorId: "mon_pane_1" });
  const command = on("monitor", { command: { run: "gh pr checks 48", every: "5m", description: "project-1 CI" }, note: "ci" }, { status: "registered", kind: "command", monitorId: "mon_1" }, "m4");
  const phrase = (row: ToolRunRow, names: CallNames) => describeCall(row, names).lead;
  expect([phrase(pane, waitingOn("mon_pane_1")), phrase(pane, waitingOn())]).toEqual(["Watching", "Watched"]);
  expect([phrase(command, waitingOn("mon_1")), phrase(command, waitingOn())]).toEqual(["Monitoring", "Monitored"]);
  // Another monitor's wait is not this one's.
  expect(phrase(pane, waitingOn("mon_1"))).toBe("Watched");
});

test("a web search reads as what was searched for; a page read as the host and path it fetched", () => {
  expect(said(row("web_search", { query: "kettle boiling point" }))).toEqual(["Searched the web for", "kettle boiling point", "text"]);
  expect(said(row("web_fetch", { url: "https://tea.test/a/b?c=1#top" }))).toEqual(["Fetched", "tea.test/a/b?c=1", "code"]);
  expect(said(row("web_fetch", { url: "https://tea.test/" }))).toEqual(["Fetched", "tea.test", "code"]);
  expect(said(row("web_fetch", { url: "not an address" }))).toEqual(["Fetched", "not an address", "code"]);
  expect(said(row("web_search", { query: "q" }, { isRunning: true }))[0]).toBe("Searching the web for");
  expect(said(row("web_fetch", { url: "https://tea.test/" }, { isRunning: true }))[0]).toBe("Fetching");
});

test("a task_board call reads as its action and running verb, with the task it acted on", () => {
  const phrase = (args: Record<string, unknown>, result: unknown = "Prices (tsk_aaaaaaaaaaa) · In review", isRunning = false) => {
    const p = describeCall({ ...on("task_board", args, isRunning ? null : result, "c_task"), isRunning }, NAMES);
    return [p.lead, p.detail, p.taskId ?? null];
  };
  expect(phrase({ action: "set_status", taskId: "tsk_aaaaaaaaaaa", status: "in review", note: "Back." })).toEqual(["Set status", "in review", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "set_status", taskId: "tsk_aaaaaaaaaaa", status: "in review" }, null, true)).toEqual(["Setting status", "in review", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "write_result", taskId: "tsk_aaaaaaaaaaa", result: "x" })).toEqual(["Saved result", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "write_result", taskId: "tsk_aaaaaaaaaaa", result: "x" }, null, true)).toEqual(["Saving result", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "edit", taskId: "tsk_aaaaaaaaaaa", title: "New" })).toEqual(["Edited task", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "edit", taskId: "tsk_aaaaaaaaaaa", title: "New" }, null, true)).toEqual(["Editing task", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "link_thread", taskId: "tsk_aaaaaaaaaaa", threadId: "thr_1" })).toEqual(["Linked thread", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "link_thread", taskId: "tsk_aaaaaaaaaaa", threadId: "thr_1" }, null, true)).toEqual(["Linking thread", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "unlink_thread", taskId: "tsk_aaaaaaaaaaa", threadId: "thr_1" })).toEqual(["Unlinked thread", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "unlink_thread", taskId: "tsk_aaaaaaaaaaa", threadId: "thr_1" }, null, true)).toEqual(["Unlinking thread", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "add_label", taskId: "tsk_aaaaaaaaaaa", label: "urgent" })).toEqual(["Labelled task", "urgent", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "add_label", taskId: "tsk_aaaaaaaaaaa", label: "urgent" }, null, true)).toEqual(["Labelling task", "urgent", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "remove_label", taskId: "tsk_aaaaaaaaaaa", label: "urgent" })).toEqual(["Removed label", "urgent", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "remove_label", taskId: "tsk_aaaaaaaaaaa", label: "urgent" }, null, true)).toEqual(["Removing label", "urgent", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "comment", taskId: "tsk_aaaaaaaaaaa", text: "x" })).toEqual(["Commented on", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "comment", taskId: "tsk_aaaaaaaaaaa", text: "x" }, null, true)).toEqual(["Commenting on", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "delete_comment", taskId: "tsk_aaaaaaaaaaa", commentId: "c1" })).toEqual(["Deleted comment on", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "delete_comment", taskId: "tsk_aaaaaaaaaaa", commentId: "c1" }, null, true)).toEqual(["Deleting comment on", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "read", taskId: "tsk_aaaaaaaaaaa" }, "[Task …]")).toEqual(["Read task", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "read", taskId: "tsk_aaaaaaaaaaa" }, null, true)).toEqual(["Reading task", "", "tsk_aaaaaaaaaaa"]);
  expect(phrase({ action: "list" }, "Prices (tsk_aaaaaaaaaaa) · Todo")).toEqual(["Read tasks", "", null]);
  expect(phrase({ action: "list" }, null, true)).toEqual(["Reading tasks", "", null]);
  // A new task is named by its line in the result.
  expect(phrase({ action: "create", title: "Bill bakery orders" }, "Bill bakery orders (tsk_bbbbbbbbbbb) · Todo")).toEqual(["Created task", "", "tsk_bbbbbbbbbbb"]);
  expect(phrase({ action: "create", title: "Bill bakery orders" }, null, true)).toEqual(["Creating task", "", null]);
});

test("a sticky_notes call reads as Added, Updated or Removed note (and present tense while running)", () => {
  const phrase = (args: Record<string, unknown>, result: unknown = '`note_aaaaaaaaaaa` Alert · "The frost alert fired" · left 15:06 · not seen yet', isRunning = false) => {
    const p = describeCall({ ...on("sticky_notes", args, isRunning ? null : result, "c_note"), isRunning }, NAMES);
    return [p.lead, p.detail];
  };
  expect(phrase({ action: "add", title: "The frost alert fired", body: "x", kind: "alert" })).toEqual(["Added note", "The frost alert fired"]);
  expect(phrase({ action: "add", title: "The frost alert fired", body: "x", kind: "alert" }, null, true)).toEqual(["Adding note", "The frost alert fired"]);
  // An update or a removal names the note by the title the answer gives.
  expect(phrase({ action: "update", noteId: "note_aaaaaaaaaaa", body: "Back to normal." })).toEqual(["Updated note", "The frost alert fired"]);
  expect(phrase({ action: "update", noteId: "note_aaaaaaaaaaa", body: "Back to normal." }, null, true)).toEqual(["Updating note", ""]);
  expect(phrase({ action: "update", noteId: "note_aaaaaaaaaaa", title: "Recovered" }, '`note_aaaaaaaaaaa` FYI · "Recovered" · left 15:06, updated 15:40 · not seen yet')).toEqual(["Updated note", "Recovered"]);
  expect(phrase({ action: "remove", noteId: "note_aaaaaaaaaaa", reason: "resolved" }, '`note_aaaaaaaaaaa` Alert · "A title with "quotes" · inside" · left 15:06 · removed 15:30')).toEqual(["Removed note", 'A title with "quotes" · inside']);
  expect(phrase({ action: "remove", noteId: "note_aaaaaaaaaaa", reason: "resolved" }, null, true)).toEqual(["Removing note", ""]);
  // The answer names what the note is about after its title: the title alone is the note's.
  expect(phrase({ action: "update", noteId: "note_aaaaaaaaaaa", body: "x" }, '`note_aaaaaaaaaaa` Alert · "The frost alert fired" · thread "Greenhouse frost watch" · left 15:06 · seen')).toEqual(["Updated note", "The frost alert fired"]);
  expect(phrase({ action: "remove", noteId: "note_aaaaaaaaaaa", reason: "done" }, '`note_aaaaaaaaaaa` To check · "Keys rotated" · task "Rotate "staging" keys" · left Nov 10 15:06, updated 15:40 · removed 15:41')).toEqual(["Removed note", "Keys rotated"]);
  // Refused, or still running: the word alone.
  expect(phrase({ action: "remove", noteId: "note_x", reason: "" }, { error: "Say in a few words why it goes: the user sees it." })).toEqual(["Removed note", ""]);
  expect(phrase({ action: "update", noteId: "note_x" }, null)).toEqual(["Updated note", ""]);
  expect(toolKind("sticky_notes", {})).toBe("note");
});

test("a calendar call reads as its action and running verb, with the entry's title", () => {
  const phrase = (args: Record<string, unknown>, result: unknown = '`cal_aaaaaaaaaaa` "Weekly progress notes" · every Monday 09:00 · next Mon 16 Nov 09:00', isRunning = false) => {
    const p = describeCall({ ...on("calendar", args, isRunning ? null : result, "c_cal"), isRunning }, NAMES);
    return [p.lead, p.detail, p.leadIsToolName ?? false];
  };
  expect(phrase({ action: "add", title: "Weekly progress notes", note: "n", repeat: "0 9 * * 1" })).toEqual(["Added to calendar", "Weekly progress notes", false]);
  expect(phrase({ action: "add", title: "Weekly progress notes", note: "n", repeat: "0 9 * * 1" }, null, true)).toEqual(["Adding to calendar", "Weekly progress notes", false]);
  // Pause, resume, skip, and generic updates read distinctly.
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", paused: true })).toEqual(["Paused on calendar", "Weekly progress notes", false]);
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", paused: true }, null, true)).toEqual(["Pausing on calendar", "", false]);
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", paused: false })).toEqual(["Resumed on calendar", "Weekly progress notes", false]);
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", paused: false }, null, true)).toEqual(["Resuming on calendar", "", false]);
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", skip: "2026-11-30" })).toEqual(["Skipped on calendar", "Weekly progress notes", false]);
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", skip: "2026-11-30" }, null, true)).toEqual(["Skipping on calendar", "", false]);
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", note: "x" }, '`cal_aaaaaaaaaaa` "A "quoted" · title" · once Tue 17 Nov 10:00')).toEqual(["Updated calendar", 'A "quoted" · title', false]);
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", note: "x" }, null, true)).toEqual(["Updating calendar", "", false]);
  expect(phrase({ action: "remove", id: "cal_aaaaaaaaaaa" }, 'Removed "Weekly progress notes".')).toEqual(["Removed from calendar", "Weekly progress notes", false]);
  expect(phrase({ action: "remove", id: "cal_aaaaaaaaaaa" }, null, true)).toEqual(["Removing from calendar", "", false]);
  // A title that holds what a rule begins with is read to its last quote: the rule holds none.
  expect(phrase({ action: "update", id: "cal_aaaaaaaaaaa", note: "x" }, '`cal_aaaaaaaaaaa` "Review "Roadmap" · daily checks" · weekdays 09:30 (America/New_York) until 18 Dec · paused by the user')).toEqual(["Updated calendar", 'Review "Roadmap" · daily checks', false]);
  expect(phrase({ action: "read" }, "Mon 16 Nov\n- 09:00 `cal_aaaaaaaaaaa` \"Weekly progress notes\"")).toEqual(["Read calendar", "", false]);
  expect(phrase({ action: "read" }, null, true)).toEqual(["Reading calendar", "", false]);
  // Refused, or still running: the word alone.
  expect(phrase({ action: "update", id: "cal_x" }, { error: "No calendar entry with that id." })).toEqual(["Updated calendar", "", false]);
  expect(phrase({ action: "remove", id: "cal_x" }, null)).toEqual(["Removed from calendar", "", false]);
  expect(toolKind("calendar", {})).toBe("calendar");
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
  expect(phrase("threads", { action: "read", threadId: "thr_1" }, null, true)).toMatchObject({ lead: "Reading thread", detail: "Release 3.21" });
  expect(phrase("read_thread", { threadId: "thr_1" })).toMatchObject({ lead: "Read thread", detail: "Release 3.21" });
  expect(phrase("threads", { action: "archive", threadId: "thr_1" })).toMatchObject({ lead: "Archived thread", detail: "Release 3.21" });
  expect(phrase("threads", { action: "send", threadId: "thr_1", text: "go" }, { error: "no" })).toMatchObject({ lead: "Sent to", detail: "Release 3.21" });
  expect(phrase("threads", { action: "send", threadId: "thr_1", text: "go" }, null, true)).toMatchObject({ lead: "Sending to", detail: "Release 3.21" });
  // threads (label) with known title puts the label in the protected tail note so long titles do not clip it.
  expect(phrase("threads", { action: "label", threadId: "thr_1", label: "ops" })).toMatchObject({ lead: "Labelled", detail: "Release 3.21", note: "ops" });
  expect(phrase("threads", { action: "label", threadId: "thr_1", label: "ops" }, null, true)).toMatchObject({ lead: "Labelling", detail: "Release 3.21", note: "ops" });
  expect(phrase("threads", { action: "label", threadId: "thr_1", label: "ops", remove: true })).toMatchObject({ lead: "Unlabelled", detail: "Release 3.21", note: "ops" });
  expect(phrase("threads", { action: "label", threadId: "thr_1", label: "ops", remove: true }, null, true)).toMatchObject({ lead: "Unlabelling", detail: "Release 3.21", note: "ops" });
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
  expect(phrase("await_stop", { threadId: "thr_missing" }, { waiting: false, stopped: "idle" })).toMatchObject({ lead: "Already stopped", detail: "" });
  // projects (archive) and legacy archive_project name the project when known.
  expect(phrase("projects", { action: "archive", projectId: "proj_1" })).toMatchObject({ lead: "Archived project", detail: "mandate-demo" });
  expect(phrase("projects", { action: "archive", projectId: "proj_1" }, null, true)).toMatchObject({ lead: "Archiving project", detail: "mandate-demo" });
  expect(phrase("projects", { action: "archive", projectId: "proj_missing" })).toMatchObject({ lead: "Archived a project", detail: "" });
  expect(phrase("archive_project", { projectId: "proj_1" })).toMatchObject({ lead: "Archived project", detail: "mandate-demo" });
  expect(phrase("archive_project", { projectId: "proj_1" }, null, true)).toMatchObject({ lead: "Archiving project", detail: "mandate-demo" });
  expect(phrase("archive_project", { projectId: "proj_missing" })).toMatchObject({ lead: "Archived a project", detail: "" });
});

// The six canvas_* tools are one `canvas` tool: each of its actions reads as
// the tool it replaced did, and old calls in a transcript read as before.
test("the canvas tool reads as the action it took", () => {
  for (const [r, words] of [
    [on("canvas", { action: "create", title: "PR #33" }, { ok: true, canvasId: "cnv_1", title: "PR #33", path: "/canvas/cnv_1" }), ["Created canvas", "PR #33", "text"]],
    [on("canvas", { action: "publish", canvasId: "cnv_9" }, { ok: true, canvasId: "cnv_9", title: "Worker report", path: "/canvas/cnv_9" }), ["Published canvas", "Worker report", "text"]],
    [on("canvas", { action: "read", canvasId: "cnv_9" }, { canvasId: "cnv_9", title: "Its own title" }), ["Read canvas", "Its own title", "text"]],
    [on("canvas", { action: "outline", canvasId: "cnv_1" }, { blocks: [] }), ["Outlined canvas", "PR #33", "text"]],
    [on("canvas", { action: "remove_section", canvasId: "cnv_1", index: 2, expectLabel: "Notes" }, { note: "source updated; publish to render it" }), ["Removed a section of canvas", "PR #33", "text"]],
    // Before its action has come in.
    [on("canvas", {}, null), ["Updated canvas", "", "text"]]
  ] as const) {
    expect([r.call.args, worded(r)]).toEqual([r.call.args, [...words]]);
  }
  const running = { call: { toolCallId: "c", toolName: "canvas", args: { action: "publish", canvasId: "cnv_1" } }, result: null, isRunning: true };
  expect(worded(running)).toEqual(["Publishing canvas", "", "text"]);
  // A publish is titled from its own result, never from a failed one.
  const failed = { call: { toolCallId: "c", toolName: "canvas", args: { action: "publish", canvasId: "cnv_9" } }, result: { result: { ok: true, canvasId: "cnv_9", title: "Worker report", path: "/canvas/cnv_9" }, isError: true, error: "read-only" }, isRunning: false };
  expect(describeCall(failed).detail).toBe("");
});

// Schedules, notices and background tasks: each call by what it did, a
// schedule by the name the call, its result or the transcript gave it, a
// stopped task by the title its starting call gave it; never by an id.
test("schedule, notify and background task calls read as what they did", () => {
  const one = (id: string, name: string) => ({ id, name, cron: "*/30 * * * *" });
  const cases: Array<[ToolRunRow, string[]]> = [
    [on("manage_schedule", { action: "create", name: "Frost watch", cron: "*/30 * * * *", check: "x", brief: "y", thread: { newTitle: "Watch" } }, { status: "created", schedule: one("sch_1", "Frost watch") }), ["Created schedule", "Frost watch", "text"]],
    // Named by its result, then by the transcript, else by nothing.
    [on("manage_schedule", { action: "update", id: "sch_2", check: "x" }, { status: "updated", schedule: one("sch_2", "Nightly import") }), ["Updated schedule", "Nightly import", "text"]],
    [on("manage_schedule", { action: "update", id: "sch_1", cron: "bad" }, { error: "bad cron" }), ["Updated schedule", "Frost watch", "text"]],
    [on("manage_schedule", { action: "update", id: "sch_9", cron: "bad" }, { error: "bad cron" }), ["Updated a schedule", "", "text"]],
    // A rename says the name it gives.
    [on("manage_schedule", { action: "update", id: "sch_1", name: "Frost watch (north)" }, { error: "no" }), ["Updated schedule", "Frost watch (north)", "text"]],
    [on("manage_schedule", { action: "pause", id: "sch_9", reason: "upstream maintenance" }, { schedules: [one("sch_9", "Weekly digest")] }), ["Paused schedule", "Weekly digest", "text"]],
    [on("manage_schedule", { action: "pause", all: true, reason: "away" }, { schedules: [one("sch_1", "Frost watch"), one("sch_2", "Nightly import")] }), ["Paused every schedule", "", "text"]],
    [on("manage_schedule", { action: "resume", id: "sch_1" }, { schedules: [one("sch_1", "Frost watch")] }), ["Resumed schedule", "Frost watch", "text"]],
    [on("manage_schedule", { action: "resume", all: true }, { schedules: [] }), ["Resumed every schedule", "", "text"]],
    [on("manage_schedule", { action: "run_now", id: "sch_1" }, { status: "running" }), ["Ran schedule", "Frost watch", "text"]],
    [on("manage_schedule", { action: "run_now", id: "sch_9" }, { outcome: "quiet", line: "nothing new" }), ["Ran a schedule", "", "text"]],
    [on("manage_schedule", { action: "delete", id: "sch_1" }, { deleted: true }), ["Deleted schedule", "Frost watch", "text"]],
    [on("manage_schedule", { action: "delete", id: "sch_9" }, { deleted: true }), ["Deleted a schedule", "", "text"]],
    // Before its action has come in.
    [on("manage_schedule", {}, null), ["Updated a schedule", "", "text"]],
    [on("list_schedules", {}, { schedules: [] }), ["Listed schedules", "", "text"]],
    // The tools manage_schedule replaced, in older transcripts.
    [on("create_schedule", { name: "Frost watch", cron: "*/30 * * * *", check: "x", brief: "y", thread: { newTitle: "Watch" } }, { status: "testing", scheduleId: "sch_1" }), ["Created schedule", "Frost watch", "text"]],
    [on("update_schedule", { id: "sch_1", check: "x" }, { ok: true }), ["Updated schedule", "Frost watch", "text"]],
    [on("pause_schedule", { id: "sch_9", reason: "x" }, { ok: true }), ["Paused a schedule", "", "text"]],
    [on("resume_schedule", { all: true }, { ok: true }), ["Resumed every schedule", "", "text"]],
    [on("run_schedule_now", { id: "sch_1" }, { status: "running" }), ["Ran schedule", "Frost watch", "text"]],
    [on("delete_schedule", { id: "sch_9" }, { deleted: true }), ["Deleted a schedule", "", "text"]],
    [on("notify", { title: "Release done", text: "All three are out." }, { sent: true }), ["Notified you", "Release done", "text"]],
    // A subagent that started is a line of its own; this row is one that did not.
    [on("subagent", { title: "Find the retry call sites", task: "x" }, { error: "20 running" }), ["Started subagent", "Find the retry call sites", "text"]],
    [on("subagent", { title: "Add a chart", task: "x", type: "page" }, { error: "busy" }), ["Started page subagent", "Add a chart", "text"]],
    [on("list_tasks", {}, { tasks: [] }), ["Listed background tasks", "", "text"]],
    [on("stop_task", { taskId: "task_1" }, { stopped: true, message: "Stopped." }), ["Stopped", "Check the greenhouse sensor IDs", "text"]],
    // Started outside this transcript: no title to give, and never its id.
    [on("stop_task", { taskId: "task_9" }, { stopped: true, message: "Stopped." }), ["Stopped a background task", "", "text"]]
  ];
  for (const [r, expected] of cases) expect([r.call.toolName, r.call.args, ...worded(r)]).toEqual([r.call.toolName, r.call.args, ...expected]);
});

test("schedule, notify and background task calls read in the present while they run", () => {
  const running = (toolName: string, args: Record<string, unknown>): ToolRunRow => ({ call: { toolCallId: "c", toolName, args }, result: null, isRunning: true });
  const cases: Array<[ToolRunRow, string[]]> = [
    [running("manage_schedule", { action: "create", name: "Frost watch" }), ["Creating schedule", "Frost watch", "text"]],
    [running("manage_schedule", { action: "update", id: "sch_1" }), ["Updating schedule", "Frost watch", "text"]],
    [running("manage_schedule", { action: "pause", all: true, reason: "x" }), ["Pausing every schedule", "", "text"]],
    [running("manage_schedule", { action: "resume", id: "sch_9" }), ["Resuming a schedule", "", "text"]],
    [running("manage_schedule", { action: "run_now", id: "sch_9" }), ["Running a schedule", "", "text"]],
    [running("manage_schedule", { action: "delete", id: "sch_1" }), ["Deleting schedule", "Frost watch", "text"]],
    [running("list_schedules", {}), ["Listing schedules", "", "text"]],
    [running("notify", { title: "Release done", text: "x" }), ["Notifying you", "Release done", "text"]],
    [running("subagent", { title: "Find the retry call sites", task: "x" }), ["Starting subagent", "Find the retry call sites", "text"]],
    [running("subagent", { title: "Add a chart", task: "x", type: "page" }), ["Starting page subagent", "Add a chart", "text"]],
    [running("list_tasks", {}), ["Listing background tasks", "", "text"]],
    [running("stop_task", { taskId: "task_1" }), ["Stopping", "Check the greenhouse sensor IDs", "text"]],
    [running("stop_task", { taskId: "task_9" }), ["Stopping a background task", "", "text"]]
  ];
  for (const [r, expected] of cases) expect([r.call.toolName, r.call.args, ...worded(r)]).toEqual([r.call.toolName, r.call.args, ...expected]);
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

test("the unified chat_history tool phrases search and read in past and present tense", () => {
  const searched = on("chat_history", { action: "search", query: "date picker" }, { threads: [] });
  const read = on("chat_history", { action: "read", threadId: "thr_1", seq: 3 }, { messages: [] });
  expect(worded(searched)).toEqual(["Searched history for", "date picker", "text"]);
  expect(worded({ ...searched, result: null, isRunning: true })).toEqual(["Searching history for", "date picker", "text"]);
  expect(worded(read)).toEqual(["Read history", "", "text"]);
  expect(worded({ ...read, result: null, isRunning: true })).toEqual(["Reading history", "", "text"]);
  expect(worded(on("chat_history", {}))).toEqual(["Checked history", "", "text"]);
});

test("the unified schedules tool phrases list and every lifecycle action in past and present tense", () => {
  const one = (id: string, name: string) => ({ id, name });
  const listed = on("schedules", { action: "list" }, { schedules: [one("sch_1", "Frost watch")] });
  const created = on("schedules", { action: "create", name: "Frost watch" }, { status: "created", schedule: one("sch_1", "Frost watch") });
  const paused = on("schedules", { action: "pause", id: "sch_1", reason: "away" }, { schedules: [one("sch_1", "Frost watch")] });
  const deleted = on("schedules", { action: "delete", id: "sch_1" }, { deleted: true });

  expect(worded(listed)).toEqual(["Listed schedules", "", "text"]);
  expect(worded({ ...listed, result: null, isRunning: true })).toEqual(["Listing schedules", "", "text"]);
  expect(worded(created)).toEqual(["Created schedule", "Frost watch", "text"]);
  expect(worded(paused)).toEqual(["Paused schedule", "Frost watch", "text"]);
  expect(worded(deleted)).toEqual(["Deleted schedule", "Frost watch", "text"]);
  expect(worded(on("schedules", {}))).toEqual(["Updated a schedule", "", "text"]);
});

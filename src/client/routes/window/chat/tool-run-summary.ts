import { formatDateTime, formatDuration } from "@/lib/format";
import { summarizeArgs } from "./tool-args-summary";
import { canvasReferenceFromResult, isCanvasReferenceCall } from "./canvas-reference";
import { keyPresses, pressesText } from "./tool-details/keys";
import { BASH_EXIT_LINE, editArgs, editResult, parseBashResult, writeArgs, writeResult } from "./tool-details/parse";
import type { LineChanges } from "@shared/line-diff";
import { DESCRIBE_TOOLS_NAME, describedToolNames, unwrapDeferredToolCall } from "@shared/deferred-tools";
import { parseFetchText, parseSearchText } from "@shared/web-tool-text";

/** How a run of tool calls reads in the transcript: one line in words, the
 *  way a person would say what happened ("Ran 3 commands, edited 2 files"),
 *  with the calls themselves one tap away. Pure, so the wording is tested
 *  without rendering. */

export interface ToolCallSpec {
  toolCallId: string;
  toolName: string;
  args: unknown;
}

export interface ToolResultSpec {
  result?: unknown;
  isError?: boolean;
  error?: string;
  createdAt?: string;
}

/** One call as the transcript knows it. */
export interface ToolRunRow {
  call: ToolCallSpec;
  result: ToolResultSpec | null;
  isRunning: boolean;
  /** When it began, derived by the caller from the completion before it;
   *  absent when that could not be known. */
  startedAt?: string;
}

type ToolRowStatus = "running" | "error" | "ok" | "pending" | "confirm";

/** The open-state key a run is marked with, one per call. A run is open when
 *  any of its calls carries the mark, so the mark survives the run gaining an
 *  earlier step — loading older messages can join one onto its front — where
 *  a key taken from the run's first message would change under it. */
export function runOpenKey(toolCallId: string): string {
  return `run:${toolCallId}`;
}

/** Beside a run's open mark, on the same call: it was opened by its red
 *  count and lists only its failed calls. Held with the marks, so the run
 *  drawn anew keeps what was opened. */
export function runFailedKey(toolCallId: string): string {
  return `run-failed:${toolCallId}`;
}

export function rowStatus(row: ToolRunRow): ToolRowStatus {
  if (row.isRunning) return "running";
  if (row.result?.isError || reportedError(row.result) || commandFailed(row)) return "error";
  if (needsConfirmationResult(row.result)) return "confirm";
  return row.result ? "ok" : "pending";
}

function needsConfirmationResult(result: ToolResultSpec | null): boolean {
  const value = result?.result;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return (value as Record<string, unknown>).needsConfirmation === true;
}

/** Commands for which exit status 1 is an answer rather than a failure: grep
 *  and rg found nothing, diff and cmp found a difference, test was false. Two
 *  and up is still a failure for them: `false` (1) and grep on a missing
 *  file (2) are errors, grep with no match (1) and diff of two differing
 *  files (1) are not. */
const EXIT_ONE_IS_AN_ANSWER = new Set(["grep", "egrep", "fgrep", "rg", "diff", "cmp", "test", "["]);

/** The exit code a bash call reported. */
function bashExitCode(result: ToolResultSpec | null): number | null {
  const value = result?.result;
  if (typeof value !== "string") return null;
  const match = BASH_EXIT_LINE.exec(value);
  return match ? Number(match[1]) : null;
}

/** The program whose exit status is the whole line's, when that can be known:
 *  a single pipeline reports its last stage's status, so that stage's program
 *  (past variable assignments, by base name). A list — `&&`, `||`, `;`, a new
 *  line — can end on any of its commands' status: `cd /missing && rg x .`
 *  exits with cd's 1 before rg runs. So a list names no program, and its
 *  non-zero exit stays a failure; a missed failure is worse than a grep that
 *  found nothing drawn in red. Quoted text is set aside first, so a `|` or
 *  `&&` inside a pattern splits nothing, and trailing `;` are dropped. */
export function answeringProgram(command: string): string | null {
  const unquoted = command
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''")
    .trim()
    .replace(/[;\s]+$/, "");
  if (/&&|\|\||;|\n/.test(unquoted)) return null;
  const stage = unquoted.split("|").at(-1)?.trim() ?? "";
  const word = stage.split(/\s+/).find((w) => w && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  return word ? word.slice(word.lastIndexOf("/") + 1) : null;
}

/** A bash call whose command exited non-zero, bar the answers: exit 1 with
 *  nothing on stderr is the usual "no" (nothing found, not there, not equal,
 *  false), whatever the line ran, and so is a 1 from a program above that
 *  answers with it, alone on its line. Said on stderr (a test that failed, a
 *  cd before the grep), any other code, or no code of its own (-1: could not
 *  start, killed), it failed. A result not in the transcript's shape (cut to
 *  a preview) has no stderr to tell by. Only how the call is drawn: the agent
 *  reads the exit code as it was. */
function unwrapCall(call: ToolCallSpec): ToolCallSpec {
  const unwrapped = unwrapDeferredToolCall(call);
  return unwrapped.deferred
    ? { toolCallId: call.toolCallId, toolName: unwrapped.toolName, args: unwrapped.args }
    : call;
}

function unwrapRow(row: ToolRunRow): ToolRunRow {
  const call = unwrapCall(row.call);
  return call === row.call ? row : { ...row, call };
}

function commandFailed(rawRow: ToolRunRow): boolean {
  const row = unwrapRow(rawRow);
  if (row.call.toolName !== "bash") return false;
  const code = bashExitCode(row.result);
  if (code === null || code === 0) return false;
  if (code !== 1) return true;
  const transcript = parseBashResult(row.result?.result);
  if (transcript !== null && transcript.stderr.trim() === "") return false;
  const program = answeringProgram(stringArg(row.call.args, "command") ?? "");
  return !(program !== null && EXIT_ONE_IS_AN_ANSWER.has(program));
}

/** A bash call's non-zero exit in the fewest words, "exit 2", said whether
 *  or not it counts as a failure: `test -f x` exiting 1 is no failure, but it
 *  is the answer. Null for any other call. */
export function bashExitNote(rawRow: ToolRunRow): string | null {
  const row = unwrapRow(rawRow);
  if (row.call.toolName !== "bash") return null;
  const code = bashExitCode(row.result);
  if (code === null || code === 0) return null;
  return `exit ${code}`;
}

/** What a web call came back with, in the fewest words: how many results a
 *  search found, how much of a page was read. Null for any other call, a
 *  failed one (the run says it failed) and a result in no shape the formatter
 *  writes (one shortened by retention). */
export function callNote(rawRow: ToolRunRow): string | null {
  const row = unwrapRow(rawRow);
  const text = row.result && !row.result.isError && typeof row.result.result === "string" ? row.result.result : null;
  if (text === null) return null;
  const count = (n: number) => n.toLocaleString("en-US");
  if (row.call.toolName === "web_search") {
    const parsed = parseSearchText(text);
    if (parsed === null) return null;
    const n = parsed === "nothing" ? 0 : parsed.results.length;
    // An answer that named no pages is not nothing.
    if (n === 0 && parsed !== "nothing" && parsed.answer) return "answer only";
    return n === 1 ? "1 result" : `${count(n)} results`;
  }
  if (row.call.toolName === "web_fetch") {
    const page = parseFetchText(text);
    if (!page) return null;
    const whole = page.start === 0 && page.end === page.length;
    return whole ? `${count(page.length)} chars` : `${count(page.end - page.start)} of ${count(page.length)} chars`;
  }
  return null;
}

/** A failure the tool reported in its result instead of raising one — send_keys
 *  answers a stale pane with `{ error: "…" }` — so the call is not flagged
 *  isError. An `error` beside `ok: true` is a note on a success. (A command's
 *  exit status is read separately, by `commandFailed`.) */
function reportedError(result: ToolResultSpec | null): string | null {
  const value = result?.result;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.ok === true) return null;
  return typeof record.error === "string" && record.error.trim() ? record.error : null;
}

/** What one call did, in words: a verb and what it acted on. */
export interface CallPhrase {
  /** The verb, or the tool's own name for a tool with no wording here. */
  lead: string;
  leadIsToolName: boolean;
  /** What it acted on — a model-written description, a file, a command. */
  detail: string;
  detailIsCode: boolean;
  /** Protected tail note drawn beside the phrase (`· ops`) so a long detail
   *  does not clip it. */
  note?: string;
  /** The owner's task it acted on: the row shows the task's chip. */
  taskId?: string;
}

/** Tools whose `description` argument is the model saying what the call is
 *  for, written to be shown here. Only these: another tool may have a
 *  parameter called `description` that means something else entirely (a
 *  memory query, say), and showing that as the call's purpose would be wrong. */
const DESCRIBED_TOOLS = new Set(["bash", "send_keys"]);

export function callDescription(rawCall: ToolCallSpec): string | null {
  const call = unwrapCall(rawCall);
  // A command monitor's sits beside the command it describes, as bash's does.
  if (call.toolName === "monitor") {
    const action = stringArg(call.args, "action");
    if (action && action !== "register") return null;
    return stringArg(objectArg(call.args, "command"), "description");
  }
  // In `panes`, `description` is the call label only for `send_keys`; for
  // `spawn` and `set_metadata` it is the pane's metadata description.
  if (call.toolName === "panes") {
    return stringArg(call.args, "action") === "send_keys" ? stringArg(call.args, "description") : null;
  }
  if (!DESCRIBED_TOOLS.has(call.toolName)) return null;
  return stringArg(call.args, "description");
}

/** The title a canvas call reports in its own result: the name the canvas had
 *  when this ran, not whatever it is called today. Nothing for a call that
 *  failed, even if its payload still looks like a success. */
function canvasTitleOf(row: Pick<ToolRunRow, "call" | "result">): string | null {
  if (row.result?.isError || !isCanvasReferenceCall(row.call)) return null;
  return canvasReferenceFromResult(row.result?.result)?.title ?? null;
}

/** What the transcript called the panes and workers calls name by id
 *  (tool-details/names.ts); a pane's name is looked up through the call that
 *  acted on it. Without it, ids show as themselves. */
export interface CallNames {
  pane(callId: string): string | null;
  worker(id: string): string | null;
  canvas(id: string): string | null;
  /** For a read of a saved tool output, the call that output came from. */
  savedOutput(callId: string): ToolRunRow | null;
  /** The thread still waits on this monitor: its row reads in the present. */
  monitorPending?(monitorId: string): boolean;
  schedule?(id: string): string | null;
  /** A background task's title, as the call that started it gave it. */
  task?(taskId: string): string | null;
  thread?(id: string): string | null;
  project?(id: string): string | null;
}

/** The schedule tools manage_schedule replaced, by the action each was: their
 *  calls stay in older transcripts. */
const RETIRED_SCHEDULE_ACTION = new Map([
  ["create_schedule", "create"], ["update_schedule", "update"], ["pause_schedule", "pause"],
  ["resume_schedule", "resume"], ["run_schedule_now", "run_now"], ["delete_schedule", "delete"]
]);

/** The project tools `projects` replaced, by the action each was: their calls
 *  stay in older transcripts. */
const RETIRED_PROJECTS_ACTION = new Map([
  ["list_projects", "list"], ["create_project", "create"], ["archive_project", "archive"]
]);

/** The memory tools `memory` replaced, by the action each was: their calls
 *  stay in older transcripts. */
const RETIRED_MEMORY_ACTION = new Map([
  ["memory_search", "search"], ["memory_read", "read"],
  ["memory_remember", "remember"], ["memory_update", "update"], ["memory_forget", "forget"]
]);

/** The worker tools `workers` replaced, by the action each was: their calls
 *  stay in older transcripts. */
const RETIRED_WORKERS_ACTION = new Map([
  ["list_workers", "list"], ["get_worker_status", "status"], ["read_worker_thread", "read"],
  ["create_worker", "create"], ["archive_worker", "archive"], ["restore_worker", "restore"]
]);

/** The pane tools `panes` replaced, by the action each was: their calls
 *  stay in older transcripts. */
const RETIRED_PANES_ACTION = new Map([
  ["list_panes", "list"], ["pane_status", "status"], ["read_pane", "read"],
  ["spawn_pane", "spawn"], ["set_pane_metadata", "set_metadata"],
  ["send_keys", "send_keys"], ["kill_pane", "kill"]
]);

/** The alarm tools `alarms` replaced, by the action each was: their calls
 *  stay in older transcripts. */
const RETIRED_ALARMS_ACTION = new Map([
  ["schedule_wake", "schedule"], ["list_my_alarms", "list"], ["cancel_alarm", "cancel"]
]);

/** The chat history tools `chat_history` replaced, by the action each was:
 *  their calls stay in older transcripts. */
const RETIRED_CHAT_HISTORY_ACTION = new Map([
  ["chat_history_search", "search"], ["chat_history_read", "read"]
]);

/** A result's fields, for a call that came back without raising. */
function resultRecord(row: ToolRunRow): Record<string, unknown> | null {
  const value = row.result && !row.result.isError ? row.result.result : null;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function resultString(row: ToolRunRow, key: string): string | null {
  const value = resultRecord(row)?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A page's address as a row shows it: host, path and query, no scheme or
 *  fragment; the text as given when it is not an address. */
function hostAndPath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" && !parsed.search ? "" : parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

/** An entry's title in the calendar tool's answer: `cal_…` "title" · <its rule> …,
 *  or Removed "title". The title may hold quotes and " · "; what follows it (the
 *  rule, the zone, until, next, paused) holds none, so it ends at the last quote. */
function calendarTitleOf(line: string): string | null {
  const removed = /^Removed "(.*)"\.$/s.exec(line);
  if (removed) return removed[1]!;
  const head = /^`cal_[A-Za-z0-9_-]+` "/.exec(line);
  if (!head) return null;
  const end = line.lastIndexOf('"');
  return end > head[0].length - 1 ? line.slice(head[0].length, end) : null;
}

/** A bookmark's title in the bookmarks tool's answer: line 1 is either
 *  `` `bmk_…` (kind) "title" `` or `Removed bookmark "title".`. */
function bookmarkTitleOf(text: string): string | null {
  const firstLine = text.split("\n", 1)[0] ?? "";
  const removed = /^Removed bookmark "(.*)"\.$/s.exec(firstLine);
  if (removed) return removed[1]!;
  const head = /^`bmk_[A-Za-z0-9_-]+` \([a-z]+\) "(.*)"$/.exec(firstLine);
  return head ? head[1]! : null;
}

/** A note's title in the tool's answer line: `id` Kind · "title" [· thread "…" | · task "…"] · left …
 *  The title may hold quotes; what follows it is cut from the first subject
 *  part, else from the last "left". */
function noteTitleOf(line: string): string | null {
  const head = /^`note_[A-Za-z0-9_-]+` [^·]+ · "/.exec(line);
  if (!head) return null;
  const rest = line.slice(head[0].length);
  const subject = rest.search(/" · (?:thread|task) "/);
  if (subject >= 0) return rest.slice(0, subject);
  const left = rest.lastIndexOf("\" · left ");
  return left >= 0 ? rest.slice(0, left) : null;
}

const SKILL_ACTION_VERBS = new Map<string, readonly [string, string]>([
  ["revert", ["Reverted skill", "Reverting skill"]],
  ["archive", ["Archived skill", "Archiving skill"]],
  ["restore", ["Restored skill", "Restoring skill"]]
]);

export function describeCall(rawRow: ToolRunRow, names?: CallNames): CallPhrase {
  const row = unwrapRow(rawRow);
  const { call } = row;
  const running = rowStatus(row) === "running";
  const verb = (done: string, active: string) => (running ? active : done);
  const words = (lead: string, detail: string, detailIsCode: boolean): CallPhrase =>
    ({ lead, leadIsToolName: false, detail, detailIsCode });
  const description = callDescription(call);
  // A pane or worker by the name the transcript gave it, else its id.
  const pane = (lead: string): CallPhrase => {
    const name = names?.pane(call.toolCallId) ?? null;
    return name ? words(lead, name, false) : words(lead, stringArg(call.args, "paneId") ?? "", true);
  };
  // Ids are looked up exactly as written: the server matched them exactly.
  const worker = (lead: string, key = "workerId"): CallPhrase => {
    const id = exactArg(call.args, key);
    const name = id ? names?.worker(id) ?? null : null;
    return name ? words(lead, name, false) : words(lead, id ?? "", true);
  };
  const threadName = (key = "threadId"): string | null => {
    const id = exactArg(call.args, key);
    return id ? names?.thread?.(id) ?? null : null;
  };
  const projectName = (key = "projectId"): string | null => {
    const id = exactArg(call.args, key);
    return id ? names?.project?.(id) ?? null : null;
  };
  const text = (lead: string, key: string): CallPhrase => words(lead, stringArg(call.args, key) ?? "", false);
  // A canvas by the title the transcript gave it; its id alone says nothing.
  const canvas = (): string | null => {
    const id = exactArg(call.args, "canvasId");
    return id ? names?.canvas(id) ?? null : null;
  };
  const code = (lead: string, key: string): CallPhrase => words(lead, stringArg(call.args, key) ?? "", true);
  // A schedule by the name the call gives, its result reports or the
  // transcript knows; its id alone says nothing.
  const schedule = (action: string | null): CallPhrase => {
    const result = resultRecord(row);
    const listed = Array.isArray(result?.schedules) && result.schedules.length === 1 ? result.schedules[0] : null;
    const reported = objectArg(result, "schedule") ?? (listed && typeof listed === "object" ? listed as Record<string, unknown> : null);
    const id = exactArg(call.args, "id");
    const name = stringArg(call.args, "name") ?? stringArg(reported, "name") ?? (id ? names?.schedule?.(id) ?? null : null);
    const every = recordArg(call.args, "all") === true && (action === "pause" || action === "resume");
    const [done, active] = action === "create" ? ["Created", "Creating"]
      : action === "pause" ? ["Paused", "Pausing"]
        : action === "resume" ? ["Resumed", "Resuming"]
          : action === "run_now" ? ["Ran", "Running"]
            : action === "delete" ? ["Deleted", "Deleting"]
              : ["Updated", "Updating"];
    if (every) return words(verb(`${done} every schedule`, `${active} every schedule`), "", false);
    return name ? words(verb(`${done} schedule`, `${active} schedule`), name, false) : words(verb(`${done} a schedule`, `${active} a schedule`), "", false);
  };

  switch (call.toolName) {
    case "bash": {
      const lead = verb("Ran", "Running");
      return description
        ? words(lead, description, false)
        : words(lead, stringArg(call.args, "command") ?? "", true);
    }
    case "panes":
    case "send_keys":
    case "read_pane":
    case "spawn_pane":
    case "kill_pane":
    case "set_pane_metadata":
    case "pane_status":
    case "list_panes": {
      const action = call.toolName === "panes"
        ? stringArg(call.args, "action")
        : (RETIRED_PANES_ACTION.get(call.toolName) ?? null);
      switch (action) {
        case "send_keys": {
          const lead = verb("Sent keys", "Sending keys");
          if (description) return words(lead, description, false);
          // Without one, what was typed and pressed, as tmux reads the args
          // (`-l` is how, not what); args in a form not read, as sent.
          const keys = recordArg(call.args, "args");
          const strings = Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [];
          const presses = keyPresses(strings);
          return words(lead, presses ? pressesText(presses) : strings.join(" "), true);
        }
        case "read":
          return pane(verb("Read", "Reading"));
        case "spawn": {
          // Its own name, else the id it came back with.
          const lead = verb("Opened pane", "Opening pane");
          const name = stringArg(call.args, "name");
          if (name) return words(lead, name, false);
          const id = resultString(row, "paneId");
          return id ? words(lead, id, true) : words(verb("Opened a pane", "Opening a pane"), "", false);
        }
        case "kill":
          return pane(verb("Closed", "Closing"));
        case "set_metadata": {
          // What it changed: the name (to what), or only the description.
          // Null or omitted leaves the name untouched; an empty string clears it.
          const rawName = recordArg(call.args, "name");
          if (typeof rawName !== "string") return pane(verb("Described", "Describing"));
          const name = stringArg(call.args, "name");
          return name ? words(verb("Renamed a pane to", "Renaming a pane to"), name, false) : pane(verb("Cleared the name of", "Clearing the name of"));
        }
        case "status":
          return pane(verb("Checked", "Checking"));
        case "list":
          return words(verb("Listed panes", "Listing panes"), "", false);
        default:
          return words(verb("Used panes", "Using panes"), "", false);
      }
    }
    case "read": {
      // A tool's output too large to hand back whole is saved to a file named
      // by a random id: said as whose output it is, as that call's own line
      // says it, and not by the id.
      const source = names?.savedOutput(call.toolCallId) ?? null;
      if (source || isSavedOutputPath(recordArg(call.args, "path"))) {
        const lead = verb("Read saved output", "Reading saved output");
        // One step back and no further: a source that is itself a read of
        // a saved output says only that, whatever the transcript links.
        const of = source && names ? describeCall(source, { ...names, savedOutput: () => null }) : null;
        return of?.detail ? words(`${lead} of`, of.detail, of.detailIsCode) : words(lead, "", false);
      }
      return words(verb("Read", "Reading"), fileName(call.args), true);
    }
    case "edit":
      return words(verb("Edited", "Editing"), fileName(call.args), true);
    case "write":
      return words(createdFile(row) ? "Created" : verb("Wrote", "Writing"), fileName(call.args), true);
    case "monitor": {
      const action = stringArg(call.args, "action");
      if (action === "list") return words(verb("Listed monitors", "Listing monitors"), "", false);
      if (action === "cancel") return words(verb("Cancelled a monitor", "Cancelling a monitor"), "", false);
      const command = objectArg(call.args, "command");
      // It goes on after the call: in the present while the thread still
      // waits on it, in the past once it fired, timed out or was cancelled.
      const monitorId = resultString(row, "monitorId");
      const waiting = running || (monitorId !== null && (names?.monitorPending?.(monitorId) ?? false));
      const tense = (ended: string, ongoing: string) => (waiting ? ongoing : ended);
      if (!command) {
        // A pane, as its monitor named it: by the name the transcript gave it.
        const name = names?.pane(call.toolCallId) ?? null;
        const lead = tense("Watched", "Watching");
        return name ? words(lead, name, false) : words(lead, stringArg(objectArg(call.args, "pane"), "paneId") ?? "", true);
      }
      // One whose condition already held registered nothing.
      const lead = resultString(row, "status") === "already_satisfied" ? "Checked" : tense("Monitored", "Monitoring");
      return description ? words(lead, description, false) : words(lead, stringArg(command, "run") ?? "", true);
    }
    case "skill": {
      const action = stringArg(call.args, "action");
      if (!action || action === "read") {
        const refPath = stringArg(call.args, "path");
        if (refPath) return code(verb("Read skill reference", "Reading skill reference"), "path");
        return code(verb("Loaded skill", "Loading skill"), "name");
      }
      if (action === "review") {
        return text(verb("Requested a skill review of", "Requesting a skill review of"), "thread");
      }
      if (action === "move") {
        const scope = stringArg(call.args, "scope");
        return running ? code("Moving skill", "name") : words("Moved skill", `${stringArg(call.args, "name") ?? ""}${scope ? ` to ${scope}` : ""}`, false);
      }
      const [done, active] = SKILL_ACTION_VERBS.get(action) ?? ["Updated skill", "Updating skill"];
      return code(verb(done, active), "name");
    }
    case "request_skill_review":
      return text(verb("Requested a skill review of", "Requesting a skill review of"), "thread");
    // update_skill is the tool manage_skill replaced: older conversations hold it.
    case "update_skill":
    case "manage_skill": {
      const action = stringArg(call.args, "action");
      if (action === "move") {
        const scope = stringArg(call.args, "scope");
        return running ? code("Moving skill", "name") : words("Moved skill", `${stringArg(call.args, "name") ?? ""}${scope ? ` to ${scope}` : ""}`, false);
      }
      const [done, active] = SKILL_ACTION_VERBS.get(action ?? "") ?? ["Updated skill", "Updating skill"];
      return code(verb(done, active), "name");
    }
    case "read_skill_reference":
      return code(verb("Read skill reference", "Reading skill reference"), "path");
    case "memory":
    case "memory_search":
    case "memory_remember":
    case "memory_update":
    case "memory_read":
    case "memory_forget": {
      const action = call.toolName === "memory"
        ? stringArg(call.args, "action")
        : (RETIRED_MEMORY_ACTION.get(call.toolName) ?? null);
      switch (action) {
        case "search":
          return text(verb("Searched memory for", "Searching memory for"), "query");
        case "remember":
          return text(verb("Remembered", "Remembering"), "content");
        case "update":
          return text(verb("Updated a memory", "Updating a memory"), "content");
        case "read": {
          const target = stringArg(call.args, "target");
          if (target === "project") return text(verb("Read the memory of", "Reading the memory of"), "project");
          return target === "user"
            ? words(verb("Read the user brief", "Reading the user brief"), "", false)
            : words(verb("Read a memory", "Reading a memory"), "", false);
        }
        case "forget":
          return words(verb("Forgot a memory", "Forgetting a memory"), "", false);
        default:
          return words(verb("Used memory", "Using memory"), "", false);
      }
    }
    case "web_search":
      return text(verb("Searched the web for", "Searching the web for"), "query");
    case "web_fetch":
      return words(verb("Fetched", "Fetching"), hostAndPath(stringArg(call.args, "url") ?? ""), true);
    case "update_plan":
      return words(verb("Updated the plan", "Updating the plan"), "", false);
    case "read_plan":
      // The manager names a worker; the worker reads its own.
      return stringArg(call.args, "workerId")
        ? worker(verb("Read the plan of", "Reading the plan of"))
        : words(verb("Read the plan", "Reading the plan"), "", false);
    case "dismiss_work_item":
      return text(verb("Cleared the worker's flag", "Clearing the worker's flag"), "reason");
    // The canvas tool reads as the action it took, as the six tools it
    // replaced each did (their calls stay in older transcripts, below).
    case "canvas":
      switch (stringArg(call.args, "action")) {
        case "create":
          return text(verb("Created canvas", "Creating canvas"), "title");
        case "publish":
          return words(verb("Published canvas", "Publishing canvas"), canvasTitleOf(row) ?? "", false);
        case "read":
          return words(verb("Read canvas", "Reading canvas"), resultString(row, "title") ?? canvas() ?? "", false);
        case "outline":
          return words(verb("Outlined canvas", "Outlining canvas"), canvas() ?? "", false);
        case "remove_section":
          return words(verb("Removed a section of canvas", "Removing a section of canvas"), canvas() ?? "", false);
        default:
          return words(verb("Updated canvas", "Updating canvas"), canvas() ?? "", false);
      }
    case "canvas_create":
      return text(verb("Created canvas", "Creating canvas"), "title");
    case "canvas_publish":
      return words(verb("Published canvas", "Publishing canvas"), canvasTitleOf(row) ?? "", false);
    case "canvas_read":
      return words(verb("Read canvas", "Reading canvas"), resultString(row, "title") ?? canvas() ?? "", false);
    case "canvas_update":
      return words(verb("Updated canvas", "Updating canvas"), stringArg(call.args, "title") ?? canvas() ?? "", false);
    case "canvas_outline":
      return words(verb("Outlined canvas", "Outlining canvas"), canvas() ?? "", false);
    case "canvas_remove_section":
      return words(verb("Removed a section of canvas", "Removing a section of canvas"), canvas() ?? "", false);
    case "message_worker":
      return worker(verb("Messaged", "Messaging"));
    case "workers":
    case "read_worker_thread":
    case "get_worker_status":
    case "archive_worker":
    case "restore_worker":
    case "create_worker":
    case "list_workers": {
      const action = call.toolName === "workers"
        ? stringArg(call.args, "action")
        : (RETIRED_WORKERS_ACTION.get(call.toolName) ?? null);
      switch (action) {
        case "read":
          return worker(verb("Read the thread of", "Reading the thread of"));
        case "plan":
          return worker(verb("Read the plan of", "Reading the plan of"));
        case "status":
          return worker(verb("Checked", "Checking"));
        case "archive":
          return worker(verb("Archived", "Archiving"));
        case "restore":
          return worker(verb("Restored", "Restoring"));
        case "create":
          return text(verb("Created worker", "Creating worker"), "name");
        case "list":
          return words(verb("Listed workers", "Listing workers"), "", false);
        default:
          return words(verb("Updated workers", "Updating workers"), "", false);
      }
    }
    case "projects":
    case "create_project":
    case "list_projects":
    case "archive_project": {
      const action = call.toolName === "projects"
        ? stringArg(call.args, "action")
        : (RETIRED_PROJECTS_ACTION.get(call.toolName) ?? null);
      switch (action) {
        case "create":
          return text(verb("Created project", "Creating project"), "name");
        case "list":
          return words(verb("Listed projects", "Listing projects"), "", false);
        case "archive": {
          const name = projectName();
          return name
            ? words(verb("Archived project", "Archiving project"), name, false)
            : words(verb("Archived a project", "Archiving a project"), "", false);
        }
        default:
          return words(verb("Updated projects", "Updating projects"), "", false);
      }
    }
    case "alarms":
    case "schedule_wake":
    case "cancel_alarm":
    case "list_my_alarms": {
      const action = call.toolName === "alarms"
        ? stringArg(call.args, "action")
        : (RETIRED_ALARMS_ACTION.get(call.toolName) ?? null);
      switch (action) {
        case "schedule": {
          // When it fires, as the server worked it out from `when` (which takes
          // durations and dates in many forms): the result's fireAt, read in the
          // viewer's time. Until then, no time is claimed.
          const fireAt = formatDateTime(resultString(row, "fireAt"));
          return fireAt
            ? words("Scheduled a wake for", fireAt, false)
            : words(verb("Scheduled a wake", "Scheduling a wake"), "", false);
        }
        case "cancel":
          // Cancelling one that already fired comes back ok, with its status.
          return resultString(row, "status") === "fired"
            ? words("Alarm had already fired", "", false)
            : words(verb("Cancelled an alarm", "Cancelling an alarm"), "", false);
        case "list":
          return words(verb("Listed alarms", "Listing alarms"), "", false);
        default:
          return words(verb("Updated alarms", "Updating alarms"), "", false);
      }
    }
    case "list_my_monitors":
      return words(verb("Listed monitors", "Listing monitors"), "", false);
    case "cancel_monitor":
      return words(verb("Cancelled a monitor", "Cancelling a monitor"), "", false);
    case "chat_history":
    case "chat_history_search":
    case "chat_history_read": {
      const action = call.toolName === "chat_history"
        ? stringArg(call.args, "action")
        : (RETIRED_CHAT_HISTORY_ACTION.get(call.toolName) ?? null);
      if (action === "search") return text(verb("Searched history for", "Searching history for"), "query");
      if (action === "read") return words(verb("Read history", "Reading history"), "", false);
      return words(verb("Checked history", "Checking history"), "", false);
    }
    case "end_sweep":
      return text(verb("Ended the sweep", "Ending the sweep"), "reason");
    case "name_thread": {
      // Named, renamed when the thread moved on to another task, or kept:
      // the user's name stays, and a repeat changes nothing. Its result says
      // which (thread-tools.ts).
      const said = row.result && !row.result.isError && typeof row.result.result === "string" ? row.result.result : "";
      const users = said.match(/^The user named this thread "(.*)"; it stays\.$/)?.[1];
      if (users !== undefined) return words("Kept your thread name", users, false);
      const kept = said.match(/^This thread is already named "(.*)"\.$/)?.[1];
      if (kept !== undefined) return words("Thread already named", kept, false);
      return /^Renamed this thread /.test(said)
        ? text(verb("Renamed the thread", "Renaming the thread"), "title")
        : text(verb("Named the thread", "Naming the thread"), "title");
    }
    // Manager's read_thread stays; personal's thread operations go through `threads`.
    case "read_thread": {
      const title = threadName();
      return title
        ? words(verb("Read thread", "Reading thread"), title, false)
        : words(verb("Read a thread", "Reading a thread"), "", false);
    }
    case "waiting_on_you":
      return words(verb("Checked what waits on you", "Checking what waits on you"), "", false);
    // A question that went through is a line of its own in the conversation
    // (AskLine); these words are for one still on its way, or refused.
    case "questions": {
      const action = stringArg(call.args, "action");
      if (action === "withdraw") {
        return words(verb("Withdrew a question", "Withdrawing a question"), "", false);
      }
      return text(verb("Asked you", "Asking you"), "question");
    }
    case "ask_user":
      return text(verb("Asked you", "Asking you"), "question");
    // Which one, the question's own line says: it is marked withdrawn there
    // (and in the row that asked, that line stands for this call too).
    case "withdraw_question":
      return words(verb("Withdrew a question", "Withdrawing a question"), "", false);
    case "await_stop": {
      const result = resultRecord(row);
      const handoff = objectArg(result, "handoff");
      const workerId = exactArg(call.args, "workerId");
      const workerName = workerId ? (names?.worker(workerId) ?? null) : null;
      const handoffName = handoff?.kind === "worker"
        ? stringArg(handoff, "workerName")
        : (stringArg(handoff, "threadTitle") ?? stringArg(handoff, "newThreadTitle"));
      const target = threadName() ?? workerName ?? handoffName;
      if (result?.waiting === false) return words("Already stopped", target ?? "", false);
      return target
        ? words(verb("Waiting on", "Arming wait on"), target, false)
        : words(verb("Waiting for it to stop", "Arming a wait"), "", false);
    }
    case "threads": {
      const action = stringArg(call.args, "action");
      const title = threadName();
      switch (action) {
        case "list": return words(verb("Listed threads", "Listing threads"), "", false);
        case "read":
          return title
            ? words(verb("Read thread", "Reading thread"), title, false)
            : words(verb("Read a thread", "Reading a thread"), "", false);
        case "send":
          if (stringArg(call.args, "newThreadTitle")) return text(verb("Opened a thread", "Opening a thread"), "newThreadTitle");
          return title
            ? words(verb("Sent to", "Sending to"), title, false)
            : words(verb("Sent to a thread", "Sending to a thread"), "", false);
        case "await_stop": {
          const result = resultRecord(row);
          const handoff = objectArg(result, "handoff");
          const handoffName = stringArg(handoff, "threadTitle") ?? stringArg(handoff, "newThreadTitle");
          const target = title ?? handoffName;
          if (result?.waiting === false) return words("Already stopped", target ?? "", false);
          return target
            ? words(verb("Waiting on", "Arming wait on"), target, false)
            : words(verb("Waiting for it to stop", "Arming a wait"), "", false);
        }
        case "rename":
          return text(verb("Renamed a thread", "Renaming a thread"), "title");
        case "label": {
          const label = stringArg(call.args, "label") ?? "";
          const remove = recordArg(call.args, "remove") === true;
          if (title) {
            const lead = remove ? verb("Unlabelled", "Unlabelling") : verb("Labelled", "Labelling");
            return { ...words(lead, title, false), ...(label ? { note: label } : {}) };
          }
          return remove
            ? words(verb("Took a label off a thread", "Taking a label off a thread"), label, false)
            : words(verb("Labelled a thread", "Labelling a thread"), label, false);
        }
        case "archive":
          return title
            ? words(verb("Archived thread", "Archiving thread"), title, false)
            : words(verb("Archived a thread", "Archiving a thread"), "", false);
        default:
          return words(verb("Updated a thread", "Updating a thread"), "", false);
      }
    }
    case DESCRIBE_TOOLS_NAME: {
      const requested = describedToolNames(call);
      const label = requested.length === 1 ? "tool schema" : "tool schemas";
      return words(verb(`Loaded ${label}`, `Loading ${label}`), requested.join(", "), requested.length > 0);
    }
    case "schedules": {
      const action = stringArg(call.args, "action");
      if (action === "list") return words(verb("Listed schedules", "Listing schedules"), "", false);
      return schedule(action);
    }
    case "manage_schedule":
      return schedule(stringArg(call.args, "action"));
    case "create_schedule":
    case "update_schedule":
    case "pause_schedule":
    case "resume_schedule":
    case "run_schedule_now":
    case "delete_schedule":
      return schedule(RETIRED_SCHEDULE_ACTION.get(call.toolName) ?? null);
    case "list_schedules":
      return words(verb("Listed schedules", "Listing schedules"), "", false);
    case "notify":
      return text(verb("Notified you", "Notifying you"), "title");
    // One that started is a line of its own (subagent-lines.ts); this row is
    // a call under way, or refused.
    case "subagent":
      return stringArg(call.args, "type") === "page"
        ? text(verb("Started page subagent", "Starting page subagent"), "title")
        : text(verb("Started subagent", "Starting subagent"), "title");
    case "list_tasks":
      return words(verb("Listed background tasks", "Listing background tasks"), "", false);
    case "stop_task": {
      const id = exactArg(call.args, "taskId");
      const title = id ? names?.task?.(id) ?? null : null;
      return title ? words(verb("Stopped", "Stopping"), title, false) : words(verb("Stopped a background task", "Stopping a background task"), "", false);
    }
    // The personal agent's task board: its word, and the task's chip.
    case "task_board": {
      const action = stringArg(call.args, "action");
      if (action === "list") return words(verb("Read tasks", "Reading tasks"), "", false);
      const said = row.result && !row.result.isError && typeof row.result.result === "string" ? row.result.result : "";
      const taskId = stringArg(call.args, "taskId") ?? said.match(/\((tsk_[A-Za-z0-9_-]{11})\)/)?.[1] ?? null;
      const withTask = (lead: string, detail = ""): CallPhrase => ({ ...words(lead, detail, false), ...(taskId ? { taskId } : {}) });
      switch (action) {
        case "read": return withTask(verb("Read task", "Reading task"));
        case "create": return withTask(verb("Created task", "Creating task"));
        case "edit": return withTask(verb("Edited task", "Editing task"));
        case "set_status": return withTask(verb("Set status", "Setting status"), stringArg(call.args, "status") ?? "");
        case "write_result": return withTask(verb("Saved result", "Saving result"));
        case "comment": return withTask(verb("Commented on", "Commenting on"));
        case "delete_comment": return withTask(verb("Deleted comment on", "Deleting comment on"));
        case "link_thread": return withTask(verb("Linked thread", "Linking thread"));
        case "unlink_thread": return withTask(verb("Unlinked thread", "Unlinking thread"));
        case "add_label": return withTask(verb("Labelled task", "Labelling task"), stringArg(call.args, "label") ?? "");
        case "remove_label": return withTask(verb("Removed label", "Removing label"), stringArg(call.args, "label") ?? "");
        default: return withTask(verb("Updated task", "Updating task"));
      }
    }
    // The personal agent's sticky notes: the word, and the note's title (an
    // update or removal names it by the answer's line).
    case "sticky_notes": {
      const action = stringArg(call.args, "action");
      const lead = action === "add" ? verb("Added note", "Adding note")
        : action === "remove" ? verb("Removed note", "Removing note")
          : verb("Updated note", "Updating note");
      const said = row.result && !row.result.isError && typeof row.result.result === "string" ? row.result.result : "";
      return words(lead, stringArg(call.args, "title") ?? noteTitleOf(said) ?? "", false);
    }
    // The personal agent's bookmarks: list/read/add/remove on Desk -> Bookmarks.
    case "bookmarks": {
      const action = stringArg(call.args, "action");
      const said = row.result && !row.result.isError && typeof row.result.result === "string" ? row.result.result : "";
      if (action === "list") {
        const query = stringArg(call.args, "query");
        const kind = stringArg(call.args, "kind");
        return words(verb("Listed bookmarks", "Listing bookmarks"), query ?? kind ?? "", false);
      }
      if (action === "read") {
        return words(verb("Read bookmark", "Reading bookmark"), bookmarkTitleOf(said) ?? "", false);
      }
      if (action === "update") {
        return words(verb("Updated bookmark", "Updating bookmark"), stringArg(call.args, "title") ?? bookmarkTitleOf(said) ?? "", false);
      }
      if (action === "remove") {
        return words(verb("Removed bookmark", "Removing bookmark"), bookmarkTitleOf(said) ?? "", false);
      }
      return words(verb("Saved bookmark", "Saving bookmark"), stringArg(call.args, "title") ?? bookmarkTitleOf(said) ?? "", false);
    }
    // The personal agent's calendar: the word, and the entry's title (a change
    // or a removal names it by the answer).
    case "calendar": {
      const action = stringArg(call.args, "action");
      if (action === "read") return words(verb("Read calendar", "Reading calendar"), "", false);
      const paused = recordArg(call.args, "paused");
      const lead = action === "add" ? verb("Added to calendar", "Adding to calendar")
        : action === "remove" ? verb("Removed from calendar", "Removing from calendar")
          : paused === true ? verb("Paused on calendar", "Pausing on calendar")
            : paused === false ? verb("Resumed on calendar", "Resuming on calendar")
              : stringArg(call.args, "skip") ? verb("Skipped on calendar", "Skipping on calendar")
                : verb("Updated calendar", "Updating calendar");
      const said = row.result && !row.result.isError && typeof row.result.result === "string" ? row.result.result : "";
      return words(lead, (action !== "remove" ? stringArg(call.args, "title") : null) ?? calendarTitleOf(said) ?? "", false);
    }
    // An ask that went through is a line of its own (SecretAskLine); this row
    // is one under way, or refused.
    case "secrets": {
      const action = stringArg(call.args, "action");
      if (action === "ask") {
        return words(verb("Asked for secret", "Asking for secret"), stringArg(call.args, "name") ?? "", true);
      }
      if (action === "withdraw") {
        const name = stringArg(call.args, "name") ?? stringArg(resultRecord(row), "name");
        return name
          ? words(verb("Withdrew secret request", "Withdrawing secret request"), name, true)
          : words(verb("Withdrew a secret request", "Withdrawing a secret request"), "", false);
      }
      return words(verb("Listed secrets", "Listing secrets"), "", false);
    }
    case "settings": {
      const action = stringArg(call.args, "action");
      const providerId = stringArg(call.args, "providerId") ?? "";
      const providerArg = objectArg(call.args, "provider");
      const providerName = providerArg && typeof providerArg.name === "string" ? providerArg.name.trim() : "";
      const mcpId = stringArg(call.args, "mcpId") ?? "";
      const mcpArg = objectArg(call.args, "mcp");
      const mcpName = mcpArg && typeof mcpArg.name === "string" ? mcpArg.name.trim() : "";
      const res = resultRecord(row);
      if (!running && res?.needsConfirmation === true) {
        switch (action) {
          case "delete_provider":
            return words("Confirmation needed to remove provider", stringArg(res, "providerName") ?? providerId, false);
          case "delete_mcp":
            return words("Confirmation needed to remove MCP server", stringArg(res, "mcpName") ?? mcpId, false);
          case "update_provider":
            return words("Confirmation needed to update provider", providerName || providerId, false);
          case "update": {
            const patch = objectArg(call.args, "patch");
            const sections = patch ? Object.keys(patch).slice(0, 3).join(", ") : "";
            return words("Confirmation needed to update settings", sections, false);
          }
          default:
            return words("Confirmation needed for settings change", "", false);
        }
      }
      switch (action) {
        case "get": {
          const section = stringArg(call.args, "section");
          return words(verb("Read settings", "Reading settings"), section && section !== "all" ? section : "", false);
        }
        case "update": {
          const patch = objectArg(call.args, "patch");
          const sections = patch ? Object.keys(patch).slice(0, 3).join(", ") : "";
          return words(verb("Updated settings", "Updating settings"), sections, false);
        }
        case "create_provider":
          return words(verb("Added provider", "Adding provider"), providerName, false);
        case "update_provider":
          return words(verb("Updated provider", "Updating provider"), providerName || providerId, false);
        case "delete_provider":
          return words(verb("Removed provider", "Removing provider"), providerId, false);
        case "list_models":
          return words(verb("Listed provider models", "Listing provider models"), providerId, false);
        case "probe_models":
          return words(verb("Probed provider models", "Probing provider models"), providerName || providerId, false);
        case "check_provider":
          return words(verb("Checked provider", "Checking provider"), providerId, false);
        case "create_mcp":
          return words(verb("Added MCP server", "Adding MCP server"), mcpName, false);
        case "update_mcp":
          return words(verb("Updated MCP server", "Updating MCP server"), mcpName || mcpId, false);
        case "delete_mcp":
          return words(verb("Removed MCP server", "Removing MCP server"), stringArg(res, "deletedMcpName") ?? mcpId, false);
        case "check_mcp":
          return words(verb("Checked MCP server", "Checking MCP server"), mcpId, false);
        case "set_pinned_models":
          return words(verb("Updated pinned models", "Updating pinned models"), stringArg(call.args, "modelRef") ?? "", false);
        case "quotas":
          return words(verb("Checked quotas", "Checking quotas"), providerId, false);
        default:
          return words(verb("Updated settings", "Updating settings"), "", false);
      }
    }
    case "mcp": {
      const action = stringArg(call.args, "action");
      const server = stringArg(call.args, "server");
      const tool = stringArg(call.args, "tool");
      if (action === "list_servers") {
        return words(verb("Listed MCP servers", "Listing MCP servers"), "", false);
      }
      if (action === "list_tools") {
        return words(verb("Listed MCP tools", "Listing MCP tools"), server ?? "", Boolean(server));
      }
      const target = server && tool ? `${server}/${tool}` : (tool ?? server ?? "");
      return words(verb("Called MCP", "Calling MCP"), target, Boolean(target));
    }
    default:
      return {
        lead: call.toolName,
        leadIsToolName: true,
        detail: summarizeArgs(call.args, canvasTitleOf(row)),
        detailIsCode: false
      };
  }
}

/** What an edit or a write changed in its file, in lines, as the server
 *  counted it over the whole file — an edit's own old and new text cannot
 *  say what it did to the lines around it. Null for any other call, for a
 *  call whose result does not say it succeeded on the very path it was
 *  asked for, and for one whose lines the server could not count. */
export function lineChanges(rawRow: ToolRunRow): LineChanges | null {
  const row = unwrapRow(rawRow);
  const value = row.result && !row.result.isError ? row.result.result : undefined;
  if (row.call.toolName === "edit") {
    const args = editArgs(row.call.args);
    const result = editResult(value);
    return args && result?.path === args.path ? result.changes : null;
  }
  if (row.call.toolName === "write") return writeOutcome(row)?.changes ?? null;
  return null;
}

/** A write's result, when it names the very path the write was asked for. */
function writeOutcome(row: ToolRunRow) {
  const args = writeArgs(row.call.args);
  const outcome = row.result && !row.result.isError ? writeResult(row.result.result) : null;
  return args && outcome?.path === args.path ? outcome : null;
}

function createdFile(row: ToolRunRow): boolean {
  return writeOutcome(row)?.created === true;
}

/** Counted phrases for a run of several calls: "ran 3 commands". */
const KINDS = new Map<string, (n: number) => string>([
  ["bash", (n) => `ran ${n} ${n === 1 ? "command" : "commands"}`],
  ["read", (n) => `read ${n} ${n === 1 ? "file" : "files"}`],
  ["edit", (n) => `edited ${n} ${n === 1 ? "file" : "files"}`],
  ["created", (n) => `created ${n} ${n === 1 ? "file" : "files"}`],
  ["send_keys", (n) => (n === 1 ? "sent keys once" : `sent keys ${n} times`)],
  ["read_pane", (n) => (n === 1 ? "read a pane" : `read panes ${n} times`)],
  // Times, not panes: a second monitor of one pane updates it.
  ["pane_monitor", (n) => (n === 1 ? "watched a pane" : `watched panes ${n} times`)],
  ["monitor", (n) => (n === 1 ? "monitored a command" : `monitored commands ${n} times`)],
  // The worker updates its own plan; the manager reads any worker's.
  ["update_plan", (n) => (n === 1 ? "updated the plan" : `updated the plan ${n} times`)],
  ["read_plan", (n) => (n === 1 ? "read a plan" : `read plans ${n} times`)],
  ["web_search", (n) => (n === 1 ? "searched the web once" : `searched the web ${n} times`)],
  ["web_fetch", (n) => `fetched ${n} ${n === 1 ? "page" : "pages"}`],
  ["mcp", (n) => `called ${n} MCP ${n === 1 ? "tool" : "tools"}`]
]);
// Maps, not object literals: the model names the tool, and a name such as
// `constructor` must not find something on Object.prototype.
const KIND_OF = new Map([
  ["bash", "bash"], ["read", "read"], ["edit", "edit"], ["write", "edit"], ["send_keys", "send_keys"],
  ["read_pane", "read_pane"], ["update_plan", "update_plan"], ["read_plan", "read_plan"],
  ["web_search", "web_search"], ["web_fetch", "web_fetch"], ["mcp", "mcp"]
]);
/** What a call counts as in a run's tally: a pane monitor as a watched pane,
 *  a command monitor as a monitored command. */
function countedKind(rawRow: ToolRunRow): string {
  const row = unwrapRow(rawRow);
  if (row.call.toolName === "monitor") {
    const action = stringArg(row.call.args, "action");
    if (action === "list" || action === "cancel") return "other";
    return objectArg(row.call.args, "command") ? "monitor" : "pane_monitor";
  }
  if (row.call.toolName === "panes") {
    const action = stringArg(row.call.args, "action");
    if (action === "send_keys") return "send_keys";
    if (action === "read") return "read_pane";
    return "other";
  }
  return KIND_OF.get(row.call.toolName) ?? "other";
}
const usedTools = (n: number) => `used ${n} ${n === 1 ? "tool" : "tools"}`;

/** The calls that do a run's work, in the order its tally names them: what it
 *  changed first. Reading panes, the plan, monitors and the rest are how the
 *  work gets done: counted, not named, so the line has room for what changed. */
const WORK = ["created", "edit", "bash", "send_keys", "read", "web_search", "web_fetch", "mcp"];

/** What a finished run of several calls did, as its line says it. */
export interface RunTally {
  /** One per kind of work, the first capitalised: "Edited 2 files", "ran 3
   *  commands". A run that did no work names every kind it called instead,
   *  in the order each first appeared: it is short, and all there is. */
  clauses: string[];
  /** Calls no clause names: the line then says how many calls there were. */
  unnamed: number;
}

function tallyOf(rows: ToolRunRow[]): RunTally {
  const counts = new Map<string, number>();
  for (const row of rows) {
    // A write that made its file is said so; any other, an edit of it.
    const kind = createdFile(row) ? "created" : countedKind(row);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const work = WORK.filter((kind) => counts.has(kind));
  const said = work.length > 0 ? work.map((kind) => [kind, counts.get(kind)!] as const) : [...counts];
  const clauses = said.map(([kind, n], index) => {
    const clause = (KINDS.get(kind) ?? usedTools)(n);
    return index === 0 ? clause.charAt(0).toUpperCase() + clause.slice(1) : clause;
  });
  return { clauses, unnamed: rows.length - said.reduce((sum, [, n]) => sum + n, 0) };
}

export interface RunSummary {
  /** A single call, or the step a run under way is on: that call's words.
   *  Exactly one of this and `tally` is set. */
  phrase: CallPhrase | null;
  /** A finished run of several calls. */
  tally: RunTally | null;
  count: number;
  failed: number;
  running: boolean;
  /** The lines its calls changed, summed over those that say (lineChanges);
   *  null when none does. */
  lines: LineChanges | null;
}

export function describeRun(rows: ToolRunRow[], names?: CallNames): RunSummary {
  const failed = rows.filter((row) => rowStatus(row) === "error").length;
  const active = rows.find((row) => rowStatus(row) === "running");
  // A run in progress reads as the step it is on; a finished one as a tally.
  const one = rows.length === 1 || active ? active ?? rows[0]! : null;
  const phrase = one ? describeCall(one, names) : null;
  const tally = one ? null : tallyOf(rows);
  const counted = rows.map(lineChanges).filter((changes): changes is LineChanges => changes !== null);
  const lines = counted.length === 0
    ? null
    : counted.reduce((sum, changes) => ({ added: sum.added + changes.added, removed: sum.removed + changes.removed }));
  return { phrase, tally, count: rows.length, failed, running: Boolean(active), lines };
}

/** Below this, a duration is noise: it is dominated by the gap between when
 *  the step finished and when its result row was written, and most calls
 *  land in the same displayed second as the message above them anyway. */
const SLOW_TOOL_DURATION_MS = 1000;

/** How long a call took, or null whenever that cannot be known for certain.
 *
 *  There is no per-tool start on the wire — a tool message's `createdAt` is
 *  when it FINISHED. `startedAt` is derived by the caller from the preceding
 *  completed event, and every way that derivation can be wrong ends in null
 *  rather than a plausible-looking number: still running, never came back, an
 *  unparseable timestamp on either side, or an end before the start (the
 *  order walked was not the order things ran). Guessing was the bug this
 *  replaced — a second tool that really took 450ms read 7.8s because it was
 *  measured from the assistant message instead of from the tool before it. */
export function rowElapsedMs(row: ToolRunRow): number | null {
  if (row.isRunning || !row.startedAt || !row.result?.createdAt) return null;
  const ms = new Date(row.result.createdAt).getTime() - new Date(row.startedAt).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** The duration worth printing: known, and slow enough to matter. */
export function slowDuration(ms: number | null): { ms: number; label: string } | null {
  if (ms === null || ms < SLOW_TOOL_DURATION_MS) return null;
  return { ms, label: formatDuration(ms) };
}

function recordArg(args: unknown, key: string): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  return (args as Record<string, unknown>)[key];
}

/** An argument that is itself an object (a monitor's `pane` or `command`), else null. */
function objectArg(args: unknown, key: string): Record<string, unknown> | null {
  const value = recordArg(args, key);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** An id argument exactly as sent, blank or not a string being none. */
function exactArg(args: unknown, key: string): string | null {
  const value = recordArg(args, key);
  return typeof value === "string" && value !== "" ? value : null;
}

function stringArg(args: unknown, key: string): string | null {
  const value = recordArg(args, key);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Where tool-output-spool.ts saves an output: `…/tool-output/<thread>/<id>.txt`,
 *  joined with the server's separator (`\` on Windows). For a read whose
 *  source is not in this transcript — another thread's output, or a path
 *  the agent mistyped. */
function isSavedOutputPath(path: unknown): boolean {
  return typeof path === "string" && /[\\/]tool-output[\\/][^\\/]+[\\/][^\\/]+\.txt$/.test(path);
}

function fileName(args: unknown): string {
  const path = stringArg(args, "path") ?? "";
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
}

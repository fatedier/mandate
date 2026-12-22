import * as fs from "node:fs";
import * as path from "node:path";
import { formatAgentTime } from "../../platform/time/agent-time.js";
import { renderRuntimeContextSections, type RuntimeContextSection } from "../agent/wake-runtime-context.js";

export interface PersonalContextInput {
  /** Optional; identity lives in `initial_context`, not dynamic updates. */
  name?: string;
  /** `state`: its word (threadContextWord); `stopReason`: why it stopped, for a stop. */
  threads: Array<{ id?: string; title: string; lastActivityAt?: string; state: string; stopReason: string | null; longLived?: boolean; workerCount: number }>;
  workers: Array<{ name: string; projectName: string; ownerThreadTitle: string | null; waiting: string | null; currentStep: string | null }>;
  /** What waits on the user; `question`: the words of one put to them. */
  waiting: Array<{ label: string; workerName: string; threadTitle: string | null; question?: string }>;
  /** What the agent waits to hear from: one line per open wait. */
  waits: Array<{ target: string; since: string; sent: string | null }>;
  /** What the agent asked the user and has no answer to. */
  questions: Array<{ id: string; question: string }>;
  /** Optional; working directory lives in `initial_context`, not dynamic updates. */
  workDir?: string;
  /** `notes/index.md` as it is on disk (null: no such file). */
  notesIndex: string | null;
  /** The zone its times are written in, as the messages' are. */
  timeZone: string;
  /** The open tasks, one per line (renderTasksSection); empty or "No open tasks." is omitted. */
  tasksSection?: string;
  /** The open sticky notes and those the user finished lately; empty or "None open." is omitted. */
  stickyNotesSection?: string;
  /** Its calendar's entries and recent user changes; empty or "None." is omitted. */
  calendarSection?: string;
  /** The notification channels it can name; empty or absent is omitted. */
  channels?: Array<{ name: string; about: string; on: boolean }>;
}

const oneLine = (text: string, max = 120) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export const NOTES_INDEX_MAX_CHARS = 8000;

/** A notes folder's `index.md` as it is on disk; null when there is none. */
export function readNotesIndex(notesDir: string): string | null {
  try {
    return fs.readFileSync(path.join(notesDir, "index.md"), "utf8");
  } catch {
    return null;
  }
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^( {0,3})(#{1,6})([ \t].*|$)/;

/** Shifts ATX Markdown headings outside fenced code blocks down by two levels
 *  (capped at `######`) so embedded Markdown (such as `notes/index.md` under
 *  `## Your notes` or schedule briefs under `## Your duty`) never collides
 *  with top-level `## ` `<runtime_state>` section headings. */
export function demoteMarkdownHeadings(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let openFence: { char: "`" | "~"; len: number } | null = null;
  let changed = false;
  const out = new Array<string>(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (openFence !== null) {
      out[i] = line;
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === openFence.char && closeMatch[1]!.length >= openFence.len) {
        openFence = null;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2]!;
      // CommonMark: backtick fence info strings may not contain backticks.
      if (marker[0] === "~" || !info.includes("`")) {
        openFence = { char: marker[0] as "`" | "~", len: marker.length };
        out[i] = line;
        continue;
      }
    }

    const headingMatch = ATX_HEADING_RE.exec(line);
    if (headingMatch) {
      const [, indent, hashes, rest] = headingMatch;
      const nextLevel = Math.min(6, hashes!.length + 2);
      if (nextLevel !== hashes!.length) {
        changed = true;
        out[i] = `${indent}${"#".repeat(nextLevel)}${rest}`;
        continue;
      }
    }
    out[i] = line;
  }

  return changed ? out.join("\n") : markdown;
}

/** The notes index for the context: the agent's own text, with embedded ATX
 *  headings demoted under `## Your notes`. */
export function renderNotesIndex(text: string | null): string {
  const body = (text ?? "").trim();
  if (!body) return "(empty)";
  const demoted = demoteMarkdownHeadings(body);
  if (demoted.length <= NOTES_INDEX_MAX_CHARS) return demoted;
  return `${demoted.slice(0, NOTES_INDEX_MAX_CHARS)}\n[Cut at ${NOTES_INDEX_MAX_CHARS} characters: shorten notes/index.md.]`;
}

/** The personal agent's dynamic runtime state as independent sections.
 *  Empty sections are omitted; idle workers with no active step or attention
 *  signal are omitted; minute-level thread activity timestamps are omitted to
 *  prevent churn; `notes/index.md` lives in its own atomic section so changes
 *  to threads or tasks never re-send it. */
export function renderPersonalRuntimeSections(input: PersonalContextInput): RuntimeContextSection[] {
  const time = (at: string) => formatAgentTime(at, input.timeZone) ?? at;
  const sections: RuntimeContextSection[] = [];

  if (input.threads.length > 0) {
    // Stable sort by title (and id) prevents pure activity-timestamp reorders
    // from churning the section hash or emitting spurious thread diffs.
    const sortedThreads = [...input.threads].sort(
      (a, b) => a.title.localeCompare(b.title) || (a.id ?? "").localeCompare(b.id ?? "")
    );
    const body = sortedThreads.map((t) => {
      const state = t.stopReason ? `${t.state}: ${oneLine(t.stopReason, 80)}` : t.state;
      const longLived = t.longLived ? " · long-lived" : "";
      const workers = t.workerCount > 0 ? ` · ${t.workerCount} worker${t.workerCount === 1 ? "" : "s"}` : "";
      return `- ${t.title} · ${state}${longLived}${workers}`;
    }).join("\n");
    sections.push({ key: "threads", heading: "## Threads", body });
  }

  // Only workers actively working on a step or needing attention; idle workers
  // are available via `workers` (`list`) without bloating every update.
  const activeWorkers = input.workers.filter((w) => w.waiting !== null || w.currentStep !== null);
  if (activeWorkers.length > 0) {
    const body = activeWorkers.map((w) => {
      const parts = [`- ${w.name} (${w.projectName})`, `thread: ${w.ownerThreadTitle ?? "none"}`];
      if (w.waiting) parts.push(w.waiting);
      if (w.currentStep) parts.push(`step: ${oneLine(w.currentStep, 80)}`);
      return parts.join(" · ");
    }).join("\n");
    sections.push({ key: "workers", heading: "## Active workers", body });
  }

  if (input.waiting.length > 0) {
    const body = input.waiting.map((w) =>
      `- ${w.workerName}: ${w.label} · thread: ${w.threadTitle ?? "none"}${w.question ? ` · asks: ${oneLine(w.question, 200)}` : ""}`
    ).join("\n");
    sections.push({ key: "waiting", heading: "## Waiting on the user", body });
  }

  if (input.waits.length > 0) {
    const body = input.waits.map((w) =>
      `- ${w.target} · since ${time(w.since)} · ${w.sent ? `"${oneLine(w.sent, 80)}"` : "nothing sent"}`
    ).join("\n");
    sections.push({ key: "waits", heading: "## What you are waiting to hear from", body });
  }

  // With the id that takes each back: a compaction can take the asking out
  // of the conversation the agent sees.
  if (input.questions.length > 0) {
    const body = input.questions.map((q) => `- ${q.id} · ${oneLine(q.question, 200)}`).join("\n");
    sections.push({ key: "questions", heading: "## What you asked the user", body });
  }

  const tasks = input.tasksSection?.trim();
  if (tasks && tasks !== "No open tasks.") {
    sections.push({ key: "tasks", heading: "## Tasks", body: tasks });
  }

  const stickyNotes = input.stickyNotesSection?.trim();
  if (stickyNotes && stickyNotes !== "None open.") {
    sections.push({ key: "sticky-notes", heading: "## Sticky notes", body: stickyNotes });
  }

  const calendar = input.calendarSection?.trim();
  if (calendar && calendar !== "None.") {
    sections.push({ key: "calendar", heading: "## Calendar", body: calendar });
  }

  if (input.channels && input.channels.length > 0) {
    const body = input.channels.map((c) => `- ${c.name} · ${c.about}${c.on ? "" : " · off"}`).join("\n");
    sections.push({ key: "channels", heading: "## Notification channels", body });
  }

  const notes = (input.notesIndex ?? "").trim();
  if (notes) {
    sections.push({ key: "notes", heading: "## Your notes", body: renderNotesIndex(notes) });
  }

  return sections;
}

/** Plain Markdown rendering of `renderPersonalRuntimeSections` for callers/tests. */
export function renderPersonalRuntimeContext(input: PersonalContextInput): string {
  return renderRuntimeContextSections(renderPersonalRuntimeSections(input));
}

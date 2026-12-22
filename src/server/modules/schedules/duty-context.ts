import * as fs from "node:fs";
import * as path from "node:path";
import { renderPromptFile } from "../../platform/prompts/prompt-template.js";
import type { DutyLevel } from "../../../shared/api/schedules.js";
import { renderRuntimeContextSections, type RuntimeContextSection } from "../agent/wake-runtime-context.js";
import { demoteMarkdownHeadings, readNotesIndex, renderNotesIndex } from "../personal/personal-context.js";
import { describeCron } from "./cron.js";
import type { ScheduleStore } from "./schedule-store.js";
import dutyContextTemplatePath from "./prompts/duty-runtime-context.md" with { type: "file" };

// Fixed wording the model reads: change it deliberately.
const LEVEL_TEXT: Record<DutyLevel, string> = {
  investigate: "investigate and recommend. Change no code unless the user's own words, quoted to you or said in this thread, ask for it. Deploying is never yours.",
  fix_for_review: "fix for review. Workers may fix what you find and open a branch or PR; report it for the user to review. Deploying is never yours."
};

export interface DutyContextInput {
  briefs: Array<{ name: string; cronText: string; brief: string }>;
  level: DutyLevel;
  notesDir: string;
  scratchDir?: string;
  notesIndex: string | null;
  agentName: string;
}

/** A duty thread's standing brief and its live `notes/index.md` as two
 *  independent runtime sections so worker churn never re-sends either and
 *  updating notes never re-sends the schedule briefs. */
export function buildDutyContextSections(input: DutyContextInput): RuntimeContextSection[] {
  const scratchDir = input.scratchDir ?? path.join(path.dirname(input.notesDir), "scratch");
  const dutyText = renderPromptFile(dutyContextTemplatePath, {
    briefs: input.briefs.map((b) => `Schedule "${b.name}" (${b.cronText}):\n${demoteMarkdownHeadings(b.brief)}`).join("\n\n"),
    level: LEVEL_TEXT[input.level],
    notesDir: input.notesDir,
    scratchDir,
    agentName: input.agentName
  }).trim();
  const dutyBody = dutyText.startsWith("## Your duty")
    ? dutyText.slice("## Your duty".length).trim()
    : dutyText;
  return [
    { key: "duty", heading: "## Your duty", body: dutyBody },
    { key: "notes", heading: "## Your notes", body: `index.md as it is now:\n${renderNotesIndex(input.notesIndex)}` }
  ];
}

/** A duty thread's rendered block of its runtime context. */
export function buildDutyContext(input: DutyContextInput): string {
  return renderRuntimeContextSections(buildDutyContextSections(input));
}

/** What the manager scope asks about a thread: is it on duty, and its sections. */
export interface DutyThreads {
  isDutyThread(threadId: string): boolean;
  context(threadId: string): string | null;
  sections?(threadId: string): RuntimeContextSection[] | null;
}

export function createDutyThreads(deps: { store: ScheduleStore; agentName: () => string }): DutyThreads {
  const buildSections = (threadId: string): RuntimeContextSection[] | null => {
    const schedules = deps.store.byThread(threadId);
    const duty = deps.store.dutyThread(threadId);
    if (schedules.length === 0 || !duty) return null;
    const scratchDir = path.join(path.dirname(duty.notesDir), "scratch");
    fs.mkdirSync(scratchDir, { recursive: true });
    return buildDutyContextSections({
      briefs: schedules.map((s) => ({ name: s.name, cronText: describeCron(s.cron), brief: s.brief })),
      level: duty.level,
      notesDir: duty.notesDir,
      scratchDir,
      notesIndex: readNotesIndex(duty.notesDir),
      agentName: deps.agentName()
    });
  };
  return {
    isDutyThread: (threadId) => deps.store.isDutyThread(threadId),
    sections: buildSections,
    context(threadId) {
      const sections = buildSections(threadId);
      return sections ? renderRuntimeContextSections(sections) : null;
    }
  };
}

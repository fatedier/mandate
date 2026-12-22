import * as fs from "node:fs";
import { renderPromptFile } from "../../platform/prompts/prompt-template.js";
import { threadNotesDir, threadScratchDir } from "../../platform/fs/resources.js";
import { readNotesIndex, renderNotesIndex } from "../personal/personal-context.js";
import type { AgentStore } from "./agent-store.js";
import { renderRuntimeContextSections, type RuntimeContextSection } from "./wake-runtime-context.js";
import threadNotesTemplatePath from "./prompts/thread-notes.md" with { type: "file" };

/** Compactions after which a manager thread keeps notes: by then each
 *  summary has been summarised again, and what the thread decided thins out. */
export const THREAD_NOTES_AT = 3;

/** What the manager scope asks about a thread that is not on duty. */
export interface ThreadNotes {
  /** Its notes block for the runtime context; null until it keeps notes. */
  context(threadId: string): string | null;
  /** Structured sections (static guide + live index) for incremental runtime state updates. */
  sections?(threadId: string): RuntimeContextSection[] | null;
  /** Legacy single-section accessor for callers/tests. */
  section?(threadId: string): RuntimeContextSection | null;
}

export function createThreadNotes(deps: { agentStore: Pick<AgentStore, "hasCompactions">; dataDir?: string }): ThreadNotes {
  const buildSections = (threadId: string): RuntimeContextSection[] | null => {
    const notesDir = threadNotesDir(threadId, deps.dataDir);
    const scratchDir = threadScratchDir(threadId, deps.dataDir);
    const index = readNotesIndex(notesDir);
    // Notes once written stay shown; before that, only a thread compacted enough.
    if (index === null && !deps.agentStore.hasCompactions(threadId, THREAD_NOTES_AT)) return null;
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(scratchDir, { recursive: true });
    const rendered = renderPromptFile(threadNotesTemplatePath, { notesDir, scratchDir }).trim();
    const guideBody = rendered.startsWith("## Your notes guide")
      ? rendered.slice("## Your notes guide".length).trim()
      : rendered;
    return [
      { key: "notes-guide", heading: "## Your notes guide", body: guideBody },
      { key: "notes", heading: "## Your notes", body: `index.md as it is now:\n${renderNotesIndex(index)}` }
    ];
  };
  return {
    sections: buildSections,
    context(threadId) {
      const sections = buildSections(threadId);
      return sections ? renderRuntimeContextSections(sections) : null;
    }
  };
}

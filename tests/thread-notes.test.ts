import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { freshStoresEnv, withTempDataDir } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";
import type { ScheduleRunner } from "../src/server/modules/schedules/schedule-manager.js";
import { threadNotesDir } from "../src/server/platform/fs/resources.js";

// A manager thread compacted again and again keeps notes that outlast the
// summaries: from its third compaction (or once it has notes), its runtime
// context shows where they are and its index. A duty thread keeps only its own.

function setup() {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-thread-notes-");
  const scheduleRunner: ScheduleRunner = { run: async () => ({ stdout: '{"wake":false}', stderr: "", exitCode: 0, timedOut: false }) };
  const runtime = testAgentRuntime(env, {
    scheduleRunner,
    scheduleClock: { now: () => Date.parse("2026-11-05T08:20:00.000Z"), setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} },
    commandRunner: testShellRunner(tempDir("shell-home-"))
  });
  const context = async (threadId: string) => (await runtime.scopes.manager.buildRuntimeContext?.(threadId)) ?? "";
  let n = 0;
  const compact = (threadId: string) => {
    n += 1;
    env.agentStore.appendMessage({
      threadId, role: "user", source: "compression",
      content: { type: "summary", summary: `what came before, part ${n}`, replacedRange: [1, 1], replacedCount: 1, compactedCount: 1, retained: [] }
    });
  };
  const index = (threadId: string, text: string) => {
    fs.mkdirSync(threadNotesDir(threadId), { recursive: true });
    fs.writeFileSync(path.join(threadNotesDir(threadId), "index.md"), text);
  };
  return { env, runtime, context, compact, index, close: () => { runtime.dispose(); data.restore(); } };
}

test("notes already on disk are shown below three compactions", async () => {
  const s = setup();
  try {
    const thread = s.env.agentStore.createManagerThread("Release 3.21").id;
    s.index(thread, "- release-3.21: tag pushed");
    expect(await s.context(thread)).toContain("index.md as it is now:\n- release-3.21: tag pushed");
  } finally { s.close(); }
});

test("static notes guide and dynamic index.md are emitted as separate runtime sections", async () => {
  const s = setup();
  try {
    const thread = s.env.agentStore.createManagerThread("Release 3.22").id;
    s.index(thread, "- release-3.22: drafting");
    const first = (await s.runtime.scopes.manager.buildRuntimeContextSections?.(thread)) ?? [];
    const guide1 = first.find((sec) => sec.key === "notes-guide");
    const notes1 = first.find((sec) => sec.key === "notes");
    expect(guide1?.heading).toBe("## Your notes guide");
    expect(notes1?.heading).toBe("## Your notes");
    expect(notes1?.body).toBe("index.md as it is now:\n- release-3.22: drafting");

    s.index(thread, "- release-3.22: shipped");
    const second = (await s.runtime.scopes.manager.buildRuntimeContextSections?.(thread)) ?? [];
    const guide2 = second.find((sec) => sec.key === "notes-guide");
    const notes2 = second.find((sec) => sec.key === "notes");
    expect(guide2?.body).toBe(guide1?.body);
    expect(notes2?.body).toBe("index.md as it is now:\n- release-3.22: shipped");
  } finally { s.close(); }
});

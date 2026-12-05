import { expect, test } from "bun:test";
import { WakeRuntimeContext, renderStateChanges } from "../src/server/modules/agent/wake-runtime-context.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { prepareAiSdkMessages } from "../src/server/modules/agent/wake-message-adapter.js";

// The personal agent's runtime digest, once its window has a full one, is sent as the
// changes since that digest: the lines added or gone under their sections.
// A full digest again once the changes sent since it would outweigh it.
// Other agents get the whole digest each time, as before.

let env: StoresEnv | null = null;

const HEADER = "[runtime_context update]\nChanges since the last full digest above, by section: \"+\" lines are new or changed, \"-\" lines are gone or replaced; lines not listed stand as that digest has them. Not authoritative state; use tools for exact current state.";

const digest = (threads: string[], waiting: string[] = []) => [
  "## Personal agent runtime context",
  "",
  "Your name: Atlas",
  "",
  "## Threads",
  "",
  ...threads.map((t) => `- ${t}`),
  ...(waiting.length > 0 ? ["", "## Waiting on the user", "", ...waiting.map((w) => `- ${w}`)] : [])
].join("\n");

function setup(changesOnly: (threadId: string) => boolean, initial: { context?: string; tasks?: string } = {}) {
  env = freshStoresEnv("md-runtime-context-changes-");
  const e = env;
  let state = digest(["Docs overhaul · working", "Release dates · idle"]);
  const context = new WakeRuntimeContext({
    agentStore: e.agentStore,
    buildSystemPrompt: () => "SYSTEM",
    buildRuntimeContext: () => state,
    contextChangesOnly: changesOnly,
    ...(initial.context ? { buildInitialContext: () => initial.context! } : {}),
    ...(initial.tasks ? { buildTasksContext: () => initial.tasks! } : {})
  });
  const thread = e.agentStore.getOrCreatePersonalThread();
  /** One wake of the thread: its context brought up to date. */
  const wake = async (threadId = thread.id) => {
    const w = e.agentStore.createWake({ threadId, reason: "user", triggerMessageId: null });
    context.begin(w.id);
    await context.ensurePromptContextMessages(threadId, w.id);
    context.end(w.id);
  };
  const contexts = (threadId = thread.id) => e.agentStore.getActiveMessages(threadId)
    .filter((m) => m.source === "runtime-context")
    .map((m) => (m.content.type === "text" ? m.content.text : ""));
  return { e, thread, wake, contexts, set: (next: string) => { state = next; } };
}

test("The personal agent's digest, changed, is sent as the changes since its window's full one", async () => {
  const s = setup(() => true);
  // Threads that stay as they are: the digest is larger than what changes in it.
  const quiet = Array.from({ length: 8 }, (_, i) => `Archive pass ${i} · idle · 0 workers`);
  s.set(digest(["Docs overhaul · working", "Release dates · idle", ...quiet]));
  await s.wake();
  expect(s.contexts()).toHaveLength(1);
  expect(s.contexts()[0]).toContain("[initial_context]");
  s.set(digest(["Docs overhaul · result to read", "Release dates · idle", ...quiet], ["question · Release dates · \"The 12th or the 19th?\""]));
  await s.wake();
  expect(s.contexts()[1]).toBe([
    HEADER,
    "",
    "## Threads",
    "- Docs overhaul · working",
    "+ Docs overhaul · result to read",
    "",
    "## Waiting on the user",
    "+ question · Release dates · \"The 12th or the 19th?\""
  ].join("\n"));
  // Unchanged: nothing more.
  await s.wake();
  expect(s.contexts()).toHaveLength(2);
  // Changed again: the changes since the full digest, not since the last changes.
  s.set(digest(["Docs overhaul · working", "Release dates · idle", ...quiet]));
  await s.wake();
  expect(s.contexts()[2]).toBe(HEADER);
});

test("once the changes sent since the full digest would outweigh it, a full digest goes again, and the changes count from it", async () => {
  const s = setup(() => true);
  const threads = (run: number, idle: number[] = []) => Array.from({ length: 12 }, (_, i) => `Thread ${i} · ${idle.includes(i) ? "idle" : "working"} · run ${run}`);
  s.set(digest(threads(1)));
  await s.wake();
  s.set(digest(threads(1, [0])));
  await s.wake();
  expect(s.contexts()[1]).toBe([HEADER, "", "## Threads", "- Thread 0 · working · run 1", "+ Thread 0 · idle · run 1"].join("\n"));
  // Every thread changed: more than the full digest itself since it, so the whole of it again.
  s.set(digest(threads(2)));
  await s.wake();
  expect(s.contexts()[2]!.startsWith("[runtime_context]\n")).toBe(true);
  expect(s.contexts()[2]).toContain("- Thread 11 · working · run 2");
  s.set(digest(threads(2, [11])));
  await s.wake();
  expect(s.contexts()[3]).toBe([HEADER, "", "## Threads", "- Thread 11 · working · run 2", "+ Thread 11 · idle · run 2"].join("\n"));
});

test("other agents get the whole digest each time, as before", async () => {
  const s = setup((threadId) => threadId === "nobody");
  await s.wake();
  s.set(digest(["Docs overhaul · result to read", "Release dates · idle"]));
  await s.wake();
  expect(s.contexts()[1]!.startsWith("[runtime_context]\n")).toBe(true);
  expect(s.contexts()[1]).toContain("- Release dates · idle");
});

test("a window whose last full digest an older version wrote gets a full digest first", async () => {
  const s = setup(() => true);
  // An older version's initial context: no state kept beside it.
  s.e.agentStore.appendMessage({ threadId: s.thread.id, role: "user", source: "runtime-context", content: { type: "text", text: `[initial_context]\nBaseline.\n\n${digest(["Docs overhaul · working"])}`, metadata: { runtimeContextKind: "initial", runtimeStateHash: "old" } } });
  await s.wake();
  expect(s.contexts()[1]!.startsWith("[runtime_context]\n")).toBe(true);
  s.set(digest(["Docs overhaul · working", "Release dates · result to read"]));
  await s.wake();
  expect(s.contexts()[2]).toBe([HEADER, "", "## Threads", "- Release dates · idle", "+ Release dates · result to read"].join("\n"));
});

test("changes are read by section: a line repeated counts each time, a section gone lists what it held, lines before any heading are a section too", () => {
  const before = ["Your name: Atlas", "", "## Threads", "- a · idle", "- a · idle", "- b · idle", "", "## Workers", "- w1 · thread: a"].join("\n");
  const after = ["Your name: Juno", "", "## Threads", "- a · idle", "- b · working"].join("\n");
  expect(renderStateChanges(before, after)).toBe([
    "- Your name: Atlas",
    "+ Your name: Juno",
    "",
    "## Threads",
    "- a · idle",
    "- b · idle",
    "+ b · working",
    "",
    "## Workers",
    "- w1 · thread: a"
  ].join("\n"));
  expect(renderStateChanges(before, before)).toBe("");
  // A line moved, unchanged, to another section: gone from one, added to the other.
  const moved = renderStateChanges(["## Waiting", "- release notes", "## Done", "- docs"].join("\n"), ["## Waiting", "## Done", "- docs", "- release notes"].join("\n"));
  expect(moved).toBe(["## Waiting", "- release notes", "", "## Done", "+ release notes"].join("\n"));
  // A section renamed with its lines: all of them under the new heading, none under the old.
  expect(renderStateChanges(["## Friday", "- call the vendor"].join("\n"), ["## Monday", "- call the vendor"].join("\n")))
    .toBe(["## Monday", "+ call the vendor", "", "## Friday", "- call the vendor"].join("\n"));
});

test("the runtime sends changes for personal, manager, and worker conversations, not subagents", () => {
  env = freshStoresEnv("md-runtime-context-changes-wiring-");
  const runtime = testAgentRuntime(env);
  try {
    const deps = (runtime.wakeScheduler as unknown as { deps: { contextChangesOnly?: (threadId: string) => boolean } }).deps;
    const personal = env.agentStore.getOrCreatePersonalThread();
    const manager = env.agentStore.createManagerThread("Docs overhaul");
    const worker = env.agentStore.getOrCreateThread("worker", "wkr_1");
    const subagent = env.agentStore.getOrCreateThread("subagent", "sub_1");
    expect([
      deps.contextChangesOnly?.(personal.id),
      deps.contextChangesOnly?.(manager.id),
      deps.contextChangesOnly?.(worker.id),
      deps.contextChangesOnly?.(subagent.id)
    ]).toEqual([true, true, true, false]);
  } finally {
    runtime.dispose();
  }
});

test("manager work-item banners (--- ... ---) act as section headings in delta digests, while plain horizontal rules do not", () => {
  const before = [
    "## Active workers",
    "- w1 (id wkr_1)",
    "",
    "--- OPEN WORK ITEMS NEEDING ATTENTION ---",
    "(none)",
    "",
    "--- YOUR QUESTIONS TO THE USER (NOT ANSWERED YET) ---",
    "(none)",
    "",
    "## Your notes",
    "---",
    "- keep this"
  ].join("\n");
  const after = [
    "## Active workers",
    "- w1 (id wkr_1)",
    "",
    "--- OPEN WORK ITEMS NEEDING ATTENTION ---",
    "(none)",
    "",
    "--- YOUR QUESTIONS TO THE USER (NOT ANSWERED YET) ---",
    "[q_1] Ship now?",
    "",
    "--- SWEEP: NOT DONE, AND NOTHING WILL WAKE THESE ---",
    "[wi_1] stalled",
    "",
    "## Your notes",
    "---",
    "- keep this",
    "- added note"
  ].join("\n");
  expect(renderStateChanges(before, after)).toBe([
    "--- YOUR QUESTIONS TO THE USER (NOT ANSWERED YET) ---",
    "- (none)",
    "+ [q_1] Ship now?",
    "",
    "--- SWEEP: NOT DONE, AND NOTHING WILL WAKE THESE ---",
    "+ [wi_1] stalled",
    "",
    "## Your notes",
    "+ added note"
  ].join("\n"));
});

test("multi-line work-item blocks under --- ... --- banners diff as whole units, preserving worker identity when questions change or move", () => {
  const before = [
    "--- OPEN WORK ITEMS NEEDING ATTENTION ---",
    "[wi_1 · p1/wkr_1 · open questions]",
    "  [w1 · Waiting for an answer] Ready",
    "  Open questions:",
    "  - First question?",
    "  - Ship now?",
    "  Last activity: 2026-12-03T00:00:00.000Z",
    "[wi_2 · p1/wkr_2 · open questions]",
    "  [w2 · Waiting for an answer] Ready",
    "  Open questions:",
    "  - Other question?",
    "  Last activity: 2026-12-03T00:00:00.000Z"
  ].join("\n");
  // Moving the identical question "- Ship now?" from wkr_1 to wkr_2 must not
  // cancel out, and both blocks must retain their [wi_... · p1/wkr_...] headers.
  const after = [
    "--- OPEN WORK ITEMS NEEDING ATTENTION ---",
    "[wi_1 · p1/wkr_1 · open questions]",
    "  [w1 · Waiting for an answer] Ready",
    "  Open questions:",
    "  - First question?",
    "  Last activity: 2026-12-03T00:00:00.000Z",
    "[wi_2 · p1/wkr_2 · open questions]",
    "  [w2 · Waiting for an answer] Ready",
    "  Open questions:",
    "  - Other question?",
    "  - Ship now?",
    "  Last activity: 2026-12-03T00:00:00.000Z"
  ].join("\n");
  const diff = renderStateChanges(before, after);
  expect(diff).toContain("- [wi_1 · p1/wkr_1 · open questions]\n-   [w1 · Waiting for an answer] Ready\n-   Open questions:\n-   - First question?\n-   - Ship now?");
  expect(diff).toContain("+ [wi_1 · p1/wkr_1 · open questions]\n+   [w1 · Waiting for an answer] Ready\n+   Open questions:\n+   - First question?\n+   Last activity:");
  expect(diff).toContain("- [wi_2 · p1/wkr_2 · open questions]\n-   [w2 · Waiting for an answer] Ready\n-   Open questions:\n-   - Other question?\n-   Last activity:");
  expect(diff).toContain("+ [wi_2 · p1/wkr_2 · open questions]\n+   [w2 · Waiting for an answer] Ready\n+   Open questions:\n+   - Other question?\n+   - Ship now?");
});

test("duty schedule briefs stay bound to their schedule header and notes subheadings (# / ###) preserve moves across sections", () => {
  const dutyBefore = [
    "## Your duty",
    "This is a duty thread.",
    "",
    "Schedule \"Morning check\" (daily at 09:00):",
    "Check error rates.",
    "### Checklist",
    "- inspect logs",
    "",
    "Schedule \"Nightly cleanup\" (daily at 04:00):",
    "Sweep old snapshots.",
    "",
    "Level: investigate and recommend.",
    "",
    "### How you work",
    "- Start every wake from your notes.",
    "",
    "### Your notes",
    "index.md as it is now:",
    "# Open",
    "- rotate cert",
    "# Resolved",
    "- old incident"
  ].join("\n");
  const dutyAfter = [
    "## Your duty",
    "This is a duty thread.",
    "",
    "Schedule \"Morning check\" (daily at 09:00):",
    "Sweep old snapshots.",
    "",
    "Schedule \"Nightly cleanup\" (daily at 04:00):",
    "Check error rates.",
    "### Checklist",
    "- inspect logs",
    "",
    "Level: investigate and recommend.",
    "",
    "### How you work",
    "- Start every wake from your notes.",
    "",
    "### Your notes",
    "index.md as it is now:",
    "# Open",
    "# Resolved",
    "- old incident",
    "- rotate cert"
  ].join("\n");
  const diff = renderStateChanges(dutyBefore, dutyAfter);
  expect(diff).toContain("- Schedule \"Morning check\" (daily at 09:00):\n- Check error rates.\n- ### Checklist\n- - inspect logs");
  expect(diff).toContain("+ Schedule \"Morning check\" (daily at 09:00):\n+ Sweep old snapshots.");
  expect(diff).toContain("- Schedule \"Nightly cleanup\" (daily at 04:00):\n- Sweep old snapshots.");
  expect(diff).toContain("+ Schedule \"Nightly cleanup\" (daily at 04:00):\n+ Check error rates.\n+ ### Checklist\n+ - inspect logs");
  expect(diff).toContain("# Open\n- rotate cert");
  expect(diff).toContain("# Resolved\n- old incident\n+ - old incident\n+ - rotate cert");
});

test("notes index sections preserve non-heading label associations (e.g. Approved vs Needs approval) when items are added", () => {
  const base = [
    "## Your notes",
    "index.md as it is now:",
    "Approved:",
    "- restart service A",
    "Needs approval:",
    "- restart service B",
    "# Unchanged",
    "- keep this quiet"
  ].join("\n");
  const underApproved = [
    "## Your notes",
    "index.md as it is now:",
    "Approved:",
    "- restart service A",
    "- restart service C",
    "Needs approval:",
    "- restart service B",
    "# Unchanged",
    "- keep this quiet"
  ].join("\n");
  const underNeedsApproval = [
    "## Your notes",
    "index.md as it is now:",
    "Approved:",
    "- restart service A",
    "Needs approval:",
    "- restart service B",
    "- restart service C",
    "# Unchanged",
    "- keep this quiet"
  ].join("\n");
  const diffApproved = renderStateChanges(base, underApproved);
  const diffNeedsApproval = renderStateChanges(base, underNeedsApproval);
  expect(diffApproved).not.toBe(diffNeedsApproval);
  expect(diffApproved).toContain("+ Approved:\n+ - restart service A\n+ - restart service C\n+ Needs approval:");
  expect(diffNeedsApproval).toContain("+ Needs approval:\n+ - restart service B\n+ - restart service C");
  // Unchanged note subsections are not repeated.
  expect(diffApproved).not.toContain("keep this quiet");
  expect(diffNeedsApproval).not.toContain("keep this quiet");
  // A "### Reporting" heading inside an ordinary manager's index.md does not disable atomic note grouping.
  const repBase = [
    "## Your notes",
    "index.md as it is now:",
    "### Reporting",
    "Approved:",
    "- restart service A",
    "Needs approval:",
    "- restart service B"
  ].join("\n");
  const repApproved = repBase.replace("- restart service A", "- restart service A\n- restart service C");
  const repNeeds = repBase.replace("- restart service B", "- restart service B\n- restart service C");
  expect(renderStateChanges(repBase, repApproved)).not.toBe(renderStateChanges(repBase, repNeeds));
  expect(renderStateChanges(repBase, repNeeds)).toContain("+ Needs approval:\n+ - restart service B\n+ - restart service C");
  // A banner like "--- Checklist ---" inside a duty schedule brief does not break schedule grouping.
  const bannerDuty = (first: string, second: string) => [
    "## Your duty",
    "This is a duty thread.",
    "",
    "Schedule \"Morning\" (daily at 09:00):",
    "--- Checklist ---",
    first,
    "",
    "Schedule \"Nightly\" (daily at 04:00):",
    second,
    "",
    "Level: investigate and recommend.",
    "",
    "### How you work",
    "- Start every wake from your notes."
  ].join("\n");
  const firstChanged = renderStateChanges(bannerDuty("Check logs.", "Check backups."), bannerDuty("Check logs.\nCheck disk space.", "Check backups."));
  const secondChanged = renderStateChanges(bannerDuty("Check logs.", "Check backups."), bannerDuty("Check logs.", "Check backups.\nCheck disk space."));
  expect(firstChanged).not.toBe(secondChanged);
  expect(firstChanged).toContain("+ Schedule \"Morning\" (daily at 09:00):\n+ --- Checklist ---\n+ Check logs.\n+ Check disk space.");
  expect(secondChanged).toContain("+ Schedule \"Nightly\" (daily at 04:00):\n+ Check backups.\n+ Check disk space.");
  // When a duty thread's index.md reuses a duty template heading ("### How you work" or "### Reporting"),
  // renderStateChanges falls back to a full digest (null) instead of mis-grouping notes.
  const ambiguousDuty = (extra: string) => [
    "## Your duty",
    "This is a duty thread.",
    "",
    "Schedule \"Morning\" (daily at 09:00):",
    "Check logs.",
    "",
    "Level: investigate and recommend.",
    "",
    "### How you work",
    "- Start every wake from your notes.",
    "",
    "### Your notes",
    "index.md as it is now:",
    "### How you work",
    "Approved:",
    "- restart service A",
    "Needs approval:",
    "- restart service B",
    extra,
    "",
    "### Reporting",
    "- Report only when needed."
  ].join("\n");
  expect(renderStateChanges(ambiguousDuty(""), ambiguousDuty("- restart service C"))).toBeNull();
});

test("a structural reorder whose diff would be empty falls back to a full digest instead of dropping the change", async () => {
  const s = setup(() => true);
  const quiet = Array.from({ length: 8 }, (_, i) => `Archive pass ${i} · idle · 0 workers`);
  s.set([
    "## Personal agent runtime context",
    "Your name: Atlas",
    "## Section A",
    ...quiet.map((q) => `- ${q}`),
    "## Section B",
    "- beta"
  ].join("\n"));
  await s.wake();
  // Swap section order with identical lines inside each section: fingerprint changes, diff is empty -> full digest.
  s.set([
    "## Personal agent runtime context",
    "Your name: Atlas",
    "## Section B",
    "- beta",
    "## Section A",
    ...quiet.map((q) => `- ${q}`)
  ].join("\n"));
  await s.wake();
  expect(s.contexts()[1]!.startsWith("[runtime_context]\n")).toBe(true);
});

test("embedded ## headings inside a schedule brief stay bound to their schedule, and moving a nested notes subsection alongside another change is never dropped", () => {
  const before = [
    "## Active workers",
    "- wkr_1 working",
    "",
    "## Your duty",
    "This is a duty thread.",
    "",
    "Schedule \"Morning check\" (daily at 09:00):",
    "## Checklist",
    "Inspect logs.",
    "",
    "Schedule \"Nightly cleanup\" (daily at 04:00):",
    "Sweep old snapshots.",
    "",
    "Schedule \"Weekly cleanup\" (Sundays at 04:00):",
    "Sweep old snapshots.",
    "",
    "Level: investigate and recommend.",
    "",
    "### How you work",
    "- Start every wake from your notes.",
    "",
    "### Your notes",
    "index.md as it is now:",
    "# Open",
    "- Incident B",
    "## Incident A",
    "- See matters/a.md",
    "# Resolved",
    "- Incident C"
  ].join("\n");
  const after = [
    "## Active workers",
    "- wkr_1 done",
    "",
    "## Your duty",
    "This is a duty thread.",
    "",
    "Schedule \"Morning check\" (daily at 09:00):",
    "## Checklist",
    "Inspect logs.",
    "",
    "Schedule \"Nightly cleanup\" (daily at 04:00):",
    "Only inspect old snapshots; do not delete them.",
    "",
    "Schedule \"Weekly cleanup\" (Sundays at 04:00):",
    "Sweep old snapshots.",
    "",
    "Level: investigate and recommend.",
    "",
    "### How you work",
    "- Start every wake from your notes.",
    "",
    "### Your notes",
    "index.md as it is now:",
    "# Open",
    "- Incident B",
    "# Resolved",
    "- Incident C",
    "## Incident A",
    "- See matters/a.md"
  ].join("\n");
  const diff = renderStateChanges(before, after);
  expect(diff).toContain("## Your duty\n- Schedule \"Nightly cleanup\" (daily at 04:00):\n- Sweep old snapshots.\n+ Schedule \"Nightly cleanup\" (daily at 04:00):\n+ Only inspect old snapshots; do not delete them.");
  expect(diff).toContain("# Resolved / ## Incident A\n+ See matters/a.md");
  expect(diff).toContain("# Open / ## Incident A\n- See matters/a.md");
  expect(diff).toContain("## Active workers\n- wkr_1 working\n+ wkr_1 done");
  // Reordering two sibling sections alongside another change falls back to full digest (null).
  const reordered = renderStateChanges(
    ["## Active workers", "- wkr_1 working", "## Alpha", "- a", "## Beta", "- b"].join("\n"),
    ["## Active workers", "- wkr_1 done", "## Beta", "- b", "## Alpha", "- a"].join("\n")
  );
  expect(reordered).toBeNull();
  // Moving an unchanged item between non-heading labels inside a section alongside another change also falls back to full digest (null).
  const relabeled = renderStateChanges(
    ["## Active workers", "- wkr_1 working", "## Your notes", "Approved:", "- item A", "Needs approval:", "- item B"].join("\n"),
    ["## Active workers", "- wkr_1 done", "## Your notes", "Approved:", "- item B", "Needs approval:", "- item A"].join("\n")
  );
  expect(relabeled).toBeNull();
  // A schedule brief containing "Level: warning" + an embedded heading keeps schedule grouping intact.
  const levelBefore = [
    "## Active workers",
    "- w1 running",
    "## Your duty",
    "This is a duty thread.",
    "",
    "Schedule \"Morning\" (daily at 09:00):",
    "Observe health.",
    "Level: warning",
    "### Checks",
    "Check error rates.",
    "",
    "Schedule \"Nightly\" (daily at 04:00):",
    "Check backups.",
    "",
    "Level: investigate and recommend.",
    "",
    "### How you work",
    "- Start every wake from your notes."
  ].join("\n");
  const levelAfter = [
    "## Active workers",
    "- w1 done",
    "## Your duty",
    "This is a duty thread.",
    "",
    "Schedule \"Morning\" (daily at 09:00):",
    "Observe health.",
    "Level: warning",
    "### Checks",
    "Check backups.",
    "",
    "Schedule \"Nightly\" (daily at 04:00):",
    "Check error rates.",
    "",
    "Level: investigate and recommend.",
    "",
    "### How you work",
    "- Start every wake from your notes."
  ].join("\n");
  const levelDiff = renderStateChanges(levelBefore, levelAfter);
  expect(levelDiff).toContain("- Schedule \"Morning\" (daily at 09:00):\n- Observe health.\n- Level: warning\n- ### Checks\n- Check error rates.");
  expect(levelDiff).toContain("+ Schedule \"Morning\" (daily at 09:00):\n+ Observe health.\n+ Level: warning\n+ ### Checks\n+ Check backups.");
  expect(levelDiff).toContain("- Schedule \"Nightly\" (daily at 04:00):\n- Check backups.");
  expect(levelDiff).toContain("+ Schedule \"Nightly\" (daily at 04:00):\n+ Check error rates.");
});

test("small changes that together outweigh the full digest bring a full digest again", async () => {
  const s = setup(() => true);
  const quiet = Array.from({ length: 8 }, (_, i) => `Archive pass ${i} · idle · 0 workers`);
  s.set(digest(["Docs overhaul · working", ...quiet]));
  await s.wake();
  // One thread goes back and forth between two states, neither the full digest's:
  // each change is two lines, but they add up.
  const kinds: string[] = [];
  for (let i = 0; i < 12; i++) {
    s.set(digest([`Docs overhaul · ${i % 2 === 0 ? "result to read" : "decision needed"}`, ...quiet]));
    await s.wake();
    kinds.push(s.contexts().at(-1)!.split("\n")[0]!);
  }
  const firstFull = kinds.indexOf("[runtime_context]");
  // Changes first, a full digest once they outweigh it, then changes again counted from it.
  expect(firstFull).toBeGreaterThan(1);
  expect(kinds.slice(0, firstFull).every((kind) => kind === "[runtime_context update]")).toBe(true);
  expect(kinds[firstFull + 1]).toBe("[runtime_context update]");
});

test("in a first context holding more than the digest, only the digest is what changes are read against", async () => {
  const s = setup(() => true, { context: "## Skills\n\n- web_search", tasks: "## Running tasks\n\n- build · running" });
  const quiet = Array.from({ length: 8 }, (_, i) => `Archive pass ${i} · idle · 0 workers`);
  s.set(digest(["Docs overhaul · working", ...quiet]));
  await s.wake();
  expect(s.contexts()[0]).toContain("## Skills");
  s.set(digest(["Docs overhaul · result to read", ...quiet]));
  await s.wake();
  expect(s.contexts()[1]).toBe([HEADER, "", "## Threads", "- Docs overhaul · working", "+ Docs overhaul · result to read"].join("\n"));
});

test("a change only to a section's heading, with nothing under it, goes as a full digest: changes could not show it", async () => {
  const s = setup(() => true);
  const quiet = Array.from({ length: 8 }, (_, i) => `Archive pass ${i} · idle · 0 workers`);
  s.set(`${digest(quiet)}\n\n## Follow up Friday`);
  await s.wake();
  s.set(`${digest(quiet)}\n\n## Follow up Monday`);
  await s.wake();
  expect(s.contexts()[1]!.startsWith("[runtime_context]\n")).toBe(true);
  expect(s.contexts()[1]).toContain("## Follow up Monday");
});

test("a digest whose headings repeat (the notes may reuse one) goes whole: changes could not say which section", async () => {
  const s = setup(() => true);
  const quiet = Array.from({ length: 8 }, (_, i) => `Archive pass ${i} · idle · 0 workers`);
  const notes = (first: string[], second: string[]) => ["## Your notes", ...first.map((l) => `- ${l}`), "## Your notes", ...second.map((l) => `- ${l}`)].join("\n");
  s.set(`${digest(quiet)}\n\n${notes(["a", "b"], [])}`);
  await s.wake();
  // A line moves from one notes section to the other.
  s.set(`${digest(quiet)}\n\n${notes(["a"], ["b"])}`);
  await s.wake();
  expect(s.contexts()[1]!.startsWith("[runtime_context]\n")).toBe(true);
});

test("the model reads the full digest and every change after it, and after a new first context only that and what follows", async () => {
  const s = setup(() => true);
  const quiet = Array.from({ length: 8 }, (_, i) => `Archive pass ${i} · idle · 0 workers`);
  const seen = () => prepareAiSdkMessages(s.e.agentStore.getActiveMessages(s.thread.id), { includeImages: false })
    .filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : m.content.map((part) => (part.type === "text" ? part.text : "")).join("")))
    .filter((text) => text.startsWith("[initial_context]") || text.startsWith("[runtime_context"))
    .map((text) => text.split("\n")[0]);
  s.set(digest(["Docs overhaul · working", ...quiet]));
  await s.wake();
  s.set(digest(["Docs overhaul · result to read", ...quiet]));
  await s.wake();
  s.set(digest(["Docs overhaul · decision needed", ...quiet]));
  await s.wake();
  expect(seen()).toEqual(["[initial_context]", "[runtime_context update]", "[runtime_context update]"]);
  // A new window's first context, as a compaction leaves it: the changes count from it.
  s.e.agentStore.appendMessage({
    threadId: s.thread.id, role: "user", source: "runtime-context",
    content: { type: "text", text: `[initial_context]\nBaseline.\n\n${digest(["Docs overhaul · decision needed", ...quiet])}`, metadata: { runtimeContextKind: "initial", runtimeStateHash: "fresh", runtimeStateBody: digest(["Docs overhaul · decision needed", ...quiet]) } }
  });
  s.set(digest(["Docs overhaul · idle", ...quiet]));
  await s.wake();
  expect(seen()).toEqual(["[initial_context]", "[runtime_context update]"]);
  expect(s.contexts().at(-1)).toBe([HEADER, "", "## Threads", "- Docs overhaul · decision needed", "+ Docs overhaul · idle"].join("\n"));
});

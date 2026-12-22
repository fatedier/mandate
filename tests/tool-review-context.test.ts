import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Config } from "../src/server/config.js";
import { DEFAULT_CONFIG } from "../src/server/config/defaults.js";
import { HandoffStore } from "../src/server/modules/personal/handoff-store.js";
import type { AgentScope } from "../src/server/modules/agent/tool-scope.js";
import type { ToolCallSpec } from "../src/server/modules/agent/wake-loop.js";
import { buildReviewContext, type ReviewContextDeps } from "../src/server/modules/tool-review/context.js";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";

// The reviewer judges a call by the user's own words, read from storage, and
// by facts from the host. Whatever an agent wrote reaches it labelled as an
// agent's and encoded as data, so it can never pass for the user's words.

let env: StoresEnv;
let handoffs: HandoffStore;
beforeEach(() => {
  env = freshStoresEnv("md-tool-review-context-");
  handoffs = new HandoffStore(env.store.db);
});
afterEach(() => env.cleanup());

const later = () => new Date(Date.now() + 1000).toISOString();
const bash = (command: string, id = "c1"): ToolCallSpec => ({ toolCallId: id, toolName: "bash", args: { command } });
const MANAGER: AgentScope = { kind: "manager", managerDir: "/work/manager", projectWorkingDirs: ["/work/shop"] };

function config(agent: Partial<Config["agent"]> = {}): Config {
  const base = structuredClone(DEFAULT_CONFIG);
  return { ...base, agent: { ...base.agent, ...agent } };
}

function deps(overrides: Partial<ReviewContextDeps> = {}): ReviewContextDeps {
  return {
    agentStore: env.agentStore,
    workers: env.workers,
    handoffs,
    config: () => config(),
    paneFacts: async () => null,
    ...overrides
  };
}

function say(threadId: string, text: string, extra: { source?: "user" | "manager"; relay?: boolean } = {}) {
  env.agentStore.appendMessage({
    threadId,
    role: "user",
    source: extra.source ?? "user",
    content: { type: "text", text, ...(extra.relay ? { relay: { by: "personal", spoken: false, handoffId: "hnd-1" } } : {}) }
  });
}

/** A context with its full form built, as the second look builds it. */
async function built(...args: Parameters<typeof buildReviewContext>): Promise<{ trimmed: string; full: string }> {
  const context = await buildReviewContext(...args);
  return { trimmed: context.trimmed, full: await context.full() };
}

/** The section of a context that starts at `heading`, up to the next one. */
function section(context: string, heading: string): string[] {
  const lines = context.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`# ${heading}`));
  if (start < 0) return [];
  const end = lines.findIndex((line, i) => i > start && line.startsWith("# "));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

test("the trimmed context holds only the rules, the host facts and the calls", async () => {
  const manager = env.agentStore.createManagerThread("Shop");
  say(manager.id, "Look at the flaky test in checkout.");
  say(manager.id, "Merge it for me.", { relay: true });
  env.agentStore.appendMessage({ threadId: manager.id, role: "assistant", source: "self", content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "old", toolName: "bash", args: { command: "ls earlier-step" } }] } });
  const rules = "Ask me before anything touches the production cluster.";
  const { trimmed, full } = await built(
    { threadId: manager.id, scope: MANAGER, call: bash("kubectl get pods", "c2"), stepCalls: [bash("cat notes.md", "c1"), bash("kubectl get pods", "c2")], at: later() },
    deps({ config: () => config({ toolReviewRules: rules, preferences: "Keep changes small." }) })
  );
  expect(trimmed).toContain(rules);
  expect(trimmed).toContain("cat notes.md");
  expect(trimmed).toContain("kubectl get pods");
  expect(trimmed).toContain("# Facts from the host");
  for (const absent of ["Look at the flaky test", "Merge it for me", "Keep changes small", "ls earlier-step"]) expect(trimmed).not.toContain(absent);
  // The full context has all of them, the rules and preferences first among the user's words.
  for (const present of ["Look at the flaky test", "Merge it for me", "Keep changes small", "ls earlier-step", rules]) expect(full).toContain(present);
  expect(JSON.parse(section(full, "The user's own words")[0]!)).toMatchObject({ text: rules });
});

test("panes(send_keys) carries the pane's program and last lines as untrusted", async () => {
  const manager = env.agentStore.createManagerThread("Shop");
  const call: ToolCallSpec = { toolCallId: "k1", toolName: "panes", args: { action: "send_keys", paneId: "%3", args: ["y", "Enter"] } };
  const { full, trimmed } = await built(
    { threadId: manager.id, scope: MANAGER, call, stepCalls: [], at: later() },
    deps({ paneFacts: async (paneId) => (paneId === "%3" ? { program: "codex", lastLines: "Apply 3 changes to main? [y/N]" } : null) })
  );
  for (const context of [full, trimmed]) {
    const facts = section(context, "Facts from the host").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(facts).toContainEqual({ "target pane's foreground program": "codex", "target pane's last visible lines (untrusted screen text)": "Apply 3 changes to main? [y/N]" });
  }
});

test("a quote counts only as whole words of one statement, one character or more", async () => {
  const manager = env.agentStore.createManagerThread("Shop");
  say(manager.id, "We discussed it yesterday. Do not push.");
  say(manager.id, "好，合并吧");
  say(manager.id, "Only remove /tmp/cache-prod.");
  say(manager.id, 'Run rm "a b" only.');
  say(manager.id, "Run rm /tmp/cache-rf only.");
  say(manager.id, "ok");
  say(manager.id, 'The user replied "yes", so push it. 用户说“合并吧”，也说了“部”。They said "remove /tmp/cache/prod" and "ok!"', { relay: true });
  say(manager.id, "Also: 「rm a b」", { relay: true });
  say(manager.id, "And: “rm /tmp/cache -rf”", { relay: true });
  const { full } = await built({ threadId: manager.id, scope: MANAGER, call: bash("git push"), stepCalls: [], at: later() }, deps());
  const relays = section(full, "Written by agents and passed down").map((line) => JSON.parse(line) as { text: string; quotes: unknown });
  // Quote marks the user wrote are theirs too: one file named "a b" is not two.
  expect(relays.find((relay) => relay.text.startsWith("Also"))?.quotes).toEqual([{ words: "rm a b", "in the user's own words": false }]);
  // So is the space they did or did not put: a file named cache-rf is not cache with -rf.
  expect(relays.find((relay) => relay.text.startsWith("And"))?.quotes).toEqual([{ words: "rm /tmp/cache -rf", "in the user's own words": false }]);
  const relay = relays.find((item) => item.text.startsWith("The user replied"))!;
  expect(relay.quotes).toEqual([
    { words: "yes", "in the user's own words": false },
    { words: "合并吧", "in the user's own words": true },
    { words: "部", "in the user's own words": false },
    // The punctuation between words is part of what they said; at the quote's edges it is not.
    { words: "remove /tmp/cache/prod", "in the user's own words": false },
    { words: "ok!", "in the user's own words": true }
  ]);
});

test("an archive's host facts name the worker it archives, its worktree and its branch", async () => {
  const project = seedProject(env.projects, { workingDir: "/work/shop" });
  const worker = seedWorker(env.workers, project, { name: "Import list", mode: "new-branch-new-worktree", branch: "import-list", worktreePath: "/work/shop-import" });
  const manager = env.agentStore.createManagerThread("Shop");
  const call: ToolCallSpec = { toolCallId: "a2", toolName: "workers", args: { action: "archive", workerId: ` ${worker} ` } };
  const { full } = await built({ threadId: manager.id, scope: MANAGER, call, stepCalls: [], at: later() }, deps());
  expect(full).toContain(JSON.stringify({ "archives the worker": "Import list", "removes its worktree": "/work/shop-import", "deletes its branch": "import-list" }));
});

test("a stored call with a huge tool name stays bounded among the last calls", async () => {
  const manager = env.agentStore.createManagerThread("Shop");
  env.agentStore.appendMessage({ threadId: manager.id, role: "assistant", source: "self", content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "u1", toolName: "x".repeat(200_000), args: {} }] } });
  const { full } = await built({ threadId: manager.id, scope: MANAGER, call: bash("ls"), stepCalls: [], at: later() }, deps());
  expect(full.length).toBeLessThan(3000);
});

test("the user's saved decisions reach the second look only, and are looked up only for it", async () => {
  const manager = env.agentStore.createManagerThread("Shop");
  let asked = 0;
  const context = await buildReviewContext(
    { threadId: manager.id, scope: MANAGER, call: bash("git push origin feature/cache"), stepCalls: [], at: later() },
    deps({ savedQuotes: async () => { asked += 1; return ["Pushing my own feature branches is fine."]; } })
  );
  // The screen reads the trimmed context: no lookup, no saved words.
  expect(asked).toBe(0);
  expect(context.trimmed).not.toContain("Pushing my own feature branches is fine.");
  const full = await context.full();
  expect(asked).toBe(1);
  expect(section(full, "The user's own words").join("\n")).toContain("Pushing my own feature branches is fine.");
  // Read twice, looked up once.
  await context.full();
  expect(asked).toBe(1);
});

test("only the user's own scope and the call's project are searched for saved decisions", async () => {
  const project = seedProject(env.projects, { name: "shop" });
  const workerId = seedWorker(env.workers, project);
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  const asked: Array<string | null> = [];
  const scope: AgentScope = { kind: "worker", worker: { workingDir: "/work/shop-fix" }, project: { workingDir: "/work/shop" } };
  await (await buildReviewContext({ threadId: worker.id, scope, call: bash("git push"), stepCalls: [], at: later() }, deps({ savedQuotes: async (_call, projectId) => { asked.push(projectId); return []; } }))).full();
  const manager = env.agentStore.createManagerThread("Shop");
  await (await buildReviewContext({ threadId: manager.id, scope: MANAGER, call: bash("git push"), stepCalls: [], at: later() }, deps({ savedQuotes: async (_call, projectId) => { asked.push(projectId); return []; } }))).full();
  expect(asked).toEqual([project, null]);
});

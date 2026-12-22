import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { buildMemorySection, WORKER_TASK_RECORD_MAX_CHARS } from "../src/server/modules/memory/context-section.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { buildWorkerScope, type WorkerScopeDeps } from "../src/server/runtime/scopes/worker-scope.js";
import { buildManagerScope } from "../src/server/runtime/scopes/manager-scope.js";
import type { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import { stub } from "./helpers/typed.js";

const NOW = Date.parse("2026-10-07T12:00:00.000Z");
const projects = ["project-1", "project-4", "project-2", "project-5"].map((name) => ({ id: `proj_${name}`, name }));

async function seeded() {
  const env = freshStoresEnv("md-memory-section-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
  memory.putBrief({ scope: "user", projectId: null, content: "Prefers bullet points.", inputDigest: "d", builtAt: "2026-10-04T12:00:00.000Z" });
  for (const p of projects) {
    memory.putBrief({ scope: "project", projectId: p.id, content: `${p.name} in one line.\n- detail of ${p.name}`, inputDigest: "d", builtAt: "2026-10-07T00:00:00.000Z" });
  }
  // The worker's record belongs to a real worker; the briefs above name invented projects.
  const records = new WorkerRecordStore(env.store.db, () => "2026-10-07T09:00:00.000Z");
  const workerId = seedWorker(env.workers, seedProject(env.projects));
  records.write({ workerId, projectId: "proj_project-1", content: "Asked: fix the CSV export. Open: e2e."});
  return { env, memory, records, workerId };
}

test("the personal agent gets the user brief and one line per project; nothing to say says nothing", async () => {
  const { memory, records } = await seeded();
  const section = buildMemorySection({ memory, records, projects, agent: { kind: "personal" }, now: NOW });
  expect(section).toContain("### About the user");
  expect(section).not.toContain("### Project ");
  for (const p of projects) expect(section).toContain(`- ${p.name} — ${p.name} in one line.`);
  const empty = freshStoresEnv("md-memory-section-empty-");
  expect(buildMemorySection({ memory: new MemoryManager(new LocalMemoryProvider(empty.store.db)), records: new WorkerRecordStore(empty.store.db), projects, agent: { kind: "personal" } })).toBe("");
});

// Memory opens a window and never changes inside it: it is
// in each scope's initial context and in no runtime-context update.
test("a worker's and a manager thread's memory is in their initial context, not their runtime context", async () => {
  const env = freshStoresEnv("md-memory-section-scopes-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
  const project1 = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const manager = env.agentStore.createManagerThread("t");
  const workerId = seedWorker(env.workers, project1, { ownerThreadId: manager.id });
  memory.putBrief({ scope: "user", projectId: null, content: "USER BRIEF", inputDigest: "d", builtAt: "2026-10-07T00:00:00.000Z" });
  memory.putBrief({ scope: "project", projectId: project1, content: "PROJECT-1 BRIEF", inputDigest: "d", builtAt: "2026-10-07T00:00:00.000Z" });
  const records = new WorkerRecordStore(env.store.db);
  records.write({ workerId, projectId: project1, content: "TASK RECORD"});
  const skillRegistry = stub<SkillRegistry>({ maybeRefresh: async () => {}, renderManifest: () => "" });

  const worker = buildWorkerScope({
    agentStore: env.agentStore, projectsStore: env.projects, workersStore: env.workers, memory, records, skillRegistry,
    tmuxRuntime: { listPanes: async () => [] }
  } as unknown as WorkerScopeDeps);
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
  const workerInitial = (await worker.buildInitialContext!(workerThread.id))!;
  for (const text of ["## Memory", "USER BRIEF", "PROJECT-1 BRIEF", "TASK RECORD"]) expect(workerInitial).toContain(text);
  expect((await worker.buildRuntimeContext!(workerThread.id)) ?? "").not.toContain("## Memory");
  expect(worker.buildMemorySection!(workerThread.id)).toContain("TASK RECORD");

  // A second project whose worker was active more recently comes first.
  const project4 = seedProject(env.projects, { name: "project-4", tmuxSessionName: "md-project-4" });
  memory.putBrief({ scope: "project", projectId: project4, content: "PROJECT-4 BRIEF", inputDigest: "d", builtAt: "2026-10-07T00:00:00.000Z" });
  const project4Worker = seedWorker(env.workers, project4, { ownerThreadId: manager.id, name: "project-4-work", tmuxWindowName: "project-4-work" });
  env.store.db.prepare("update workers set updated_at = ? where id = ?").run("2026-10-01T00:00:00.000Z", workerId);
  env.store.db.prepare("update workers set updated_at = ? where id = ?").run("2026-10-06T00:00:00.000Z", project4Worker);
  const managerScope = buildManagerScope({ agentStore: env.agentStore, projectsStore: env.projects, workersStore: env.workers, memory, records, skillRegistry });
  const managerInitial = (await managerScope.buildInitialContext!(manager.id))!;
  for (const text of ["## Memory", "USER BRIEF", "### Project project-1", "PROJECT-1 BRIEF"]) expect(managerInitial).toContain(text);
  expect(managerInitial.indexOf("### Project project-4")).toBeGreaterThan(-1);
  expect(managerInitial.indexOf("### Project project-4")).toBeLessThan(managerInitial.indexOf("### Project project-1"));
  expect(await managerScope.buildRuntimeContext!(manager.id)).not.toContain("## Memory");
  // Activity is the worker's conversation, which leaves its worker row as it was.
  env.agentStore.appendMessage({ threadId: workerThread.id, role: "user", source: "user", content: { type: "text", text: "and the e2e?" } });
  const afterTalk = (await managerScope.buildInitialContext!(manager.id))!;
  expect(afterTalk.indexOf("### Project project-1")).toBeLessThan(afterTalk.indexOf("### Project project-4"));
  // Pinning a quiet worker touches its worker row, not its conversation.
  const project4Thread = env.agentStore.getOrCreateThread("worker", project4Worker);
  const old = env.agentStore.appendMessage({ threadId: project4Thread.id, role: "user", source: "user", content: { type: "text", text: "start" } });
  env.store.db.prepare("update agent_messages set created_at = ? where id = ?").run("2026-10-02T00:00:00.000Z", old.id);
  env.store.db.prepare("update workers set updated_at = ? where id = ?").run("2099-01-01T00:00:00.000Z", project4Worker);
  const afterPin = (await managerScope.buildInitialContext!(manager.id))!;
  expect(afterPin.indexOf("### Project project-1")).toBeLessThan(afterPin.indexOf("### Project project-4"));
});

test("a worker task record at or below the inline cap is included verbatim", async () => {
  const { memory, records, workerId } = await seeded();
  const exact = "a".repeat(WORKER_TASK_RECORD_MAX_CHARS);
  records.write({ workerId, projectId: "proj_project-1", content: exact });

  const section = buildMemorySection({
    memory,
    records,
    projects,
    agent: { kind: "worker", projectId: "proj_project-1", workerId },
    now: NOW
  });

  expect(section).toContain(exact);
  expect(section).not.toContain("characters omitted from the middle");
});

test("an oversized worker task record preserves head and tail and points to memory(read)", async () => {
  const { memory, records, workerId } = await seeded();
  const headLines = Array.from({ length: 40 }, (_, i) => `RULE_${i}: standing release rule ${"x".repeat(35)}`);
  const middleLines = Array.from({ length: 120 }, (_, i) => `OLD_ROUND_${i}: completed historical log ${"y".repeat(45)}`);
  const tailLines = Array.from({ length: 50 }, (_, i) => `  LATEST_${i}: current active state ${"z".repeat(40)}`);
  const full = [...headLines, ...middleLines, ...tailLines].join("\n");
  expect(full.length).toBeGreaterThan(WORKER_TASK_RECORD_MAX_CHARS);

  const written = records.write({ workerId, projectId: "proj_project-1", content: full });
  const section = buildMemorySection({
    memory,
    records,
    projects,
    agent: { kind: "worker", projectId: "proj_project-1", workerId },
    now: NOW
  });

  const recordHeading = "### This worker's task record";
  const recordBlock = section.slice(section.indexOf(recordHeading));
  expect(recordBlock).toContain("RULE_0: standing release rule");
  expect(recordBlock).toContain("  LATEST_49: current active state");
  expect(recordBlock).not.toContain("OLD_ROUND_60:");
  expect(recordBlock).toContain("characters omitted from the middle");
  expect(recordBlock).toContain(`memory({ action: "read", target: "memory", id: "${written.record.id}" })`);
  // Snaps cleanly to line boundaries and preserves leading indentation on the first kept tail line.
  const [, afterNotice] = recordBlock.split("...]\n\n");
  expect(afterNotice).toBeDefined();
  expect(afterNotice!.split("\n")[0]).toMatch(/^  LATEST_\d+: current active state /);
  // Folding stays bounded below the full cap rather than inflating near the threshold.
  expect(recordBlock.length).toBeLessThan(WORKER_TASK_RECORD_MAX_CHARS);
  // Stored record remains intact so memory(read) returns the complete text.
  expect(records.get(workerId)?.content).toBe(full);
});

test("a worker task record just above the cap still folds shorter than the original", async () => {
  const { memory, records, workerId } = await seeded();
  const full = "x".repeat(WORKER_TASK_RECORD_MAX_CHARS + 1);
  records.write({ workerId, projectId: "proj_project-1", content: full });

  const section = buildMemorySection({
    memory,
    records,
    projects,
    agent: { kind: "worker", projectId: "proj_project-1", workerId },
    now: NOW
  });

  const recordBlock = section.slice(section.indexOf("### This worker's task record"));
  const body = recordBlock.slice(recordBlock.indexOf("\n") + 1);
  expect(body).toContain("characters omitted from the middle");
  expect(body.length).toBeLessThan(full.length);
});

test("an oversized single-line task record folds cleanly without splitting surrogate pairs", async () => {
  const { memory, records, workerId } = await seeded();
  // Leading ASCII shifts every emoji onto an odd index so fixed-offset slicing lands mid-pair.
  const full = `a${"🚀".repeat(4_000)}b`;
  const written = records.write({ workerId, projectId: "proj_project-1", content: full });

  const section = buildMemorySection({
    memory,
    records,
    projects,
    agent: { kind: "worker", projectId: "proj_project-1", workerId },
    now: NOW
  });

  const recordBlock = section.slice(section.indexOf("### This worker's task record"));
  expect(recordBlock).toContain(`memory({ action: "read", target: "memory", id: "${written.record.id}" })`);
  expect(recordBlock).toContain("a🚀");
  expect(recordBlock).toContain("🚀b");
  expect(recordBlock.length).toBeLessThan(WORKER_TASK_RECORD_MAX_CHARS);
  // Verify no lone UTF-16 surrogates were introduced.
  const hasLoneSurrogate = (text: string): boolean => {
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
        return true;
      }
      if (code >= 0xdc00 && code <= 0xdfff) return true;
    }
    return false;
  };
  expect(hasLoneSurrogate(recordBlock)).toBe(false);
});

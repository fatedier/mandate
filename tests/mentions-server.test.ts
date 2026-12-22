import { describe, expect, test } from "bun:test";
import { mentionModelLines, resolveMentions } from "../src/server/modules/agent/mentions.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";
import { mentionsOf } from "../src/shared/mentions.js";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import { LearnedSkillStore, type LearnedSkillWhere } from "../src/server/modules/skills/learned-skill-store.js";
import type { SkillEntry } from "../src/server/modules/skills/skill-loader.js";
import { API_PATHS, API_ROUTES } from "../src/shared/api/routes.js";
import { freshAgentEnv, freshStoresEnv, NOOP_WAKE, seedProject, seedWorker, type StoresEnv } from "./helpers/fixtures.js";
import { buildAgentsTestApp, buildTestScopes, postJson } from "./helpers/test-app.js";

const mention = (id: string, label = "Some thread") => ({ kind: "thread", id, label });

function setup(prefix: string) {
  const env = freshAgentEnv(prefix);
  const open = env.agentStore.createManagerThread("Parser error messages");
  const receiving = env.agentStore.createManagerThread("Docs overhaul");
  const canvases = new CanvasStore(env.store.db, env.dir);
  return { env, open, receiving, canvases, deps: { agentStore: env.agentStore, canvases } };
}

test("a canvas mention is kept for a canvas that is there; the model reads its id and the tool that reads it", () => {
  const s = setup("md-mentions-canvas-");
  const canvas = s.canvases.create({ title: "Thumbnail cache report", scope: "manager", scopeId: null, threadId: s.open.id });
  const m = { kind: "canvas", id: canvas.id, label: "Thumbnail cache report" };
  expect(resolveMentions(s.deps, s.receiving.id, [m, { kind: "canvas", id: "cnv_missing0000", label: "Gone" }])).toEqual([m]);
  expect(mentionModelLines([m])).toBe(`[Mentioned canvas "Thumbnail cache report", canvasId ${canvas.id}; read it with canvas (action read)]\n`);
});

test("malformed entries are dropped and at most ten are kept", () => {
  const s = setup("md-mentions-malformed-");
  expect(resolveMentions(s.deps, s.receiving.id, "nope")).toStrictEqual([]);
  expect(resolveMentions(s.deps, s.receiving.id, [null, 3, { kind: "thread", id: s.open.id }, { kind: "thread", id: s.open.id, label: "" }])).toStrictEqual([]);
  const twelve = Array.from({ length: 12 }, () => mention(s.open.id, "Parser error messages"));
  expect(resolveMentions(s.deps, s.receiving.id, twelve)).toHaveLength(10);
});

test("the model reads one line per mention: manager uses read_thread, personal and side chat capture threads (read)", () => {
  expect(mentionModelLines([{ kind: "thread", id: "thr_a", label: "Parser error messages" }]))
    .toBe('[Mentioned thread "Parser error messages", threadId thr_a; read it with read_thread]\n');
  expect(mentionModelLines([mention("thr_a", "A"), mention("thr_b", "B")]))
    .toBe('[Mentioned thread "A", threadId thr_a; read it with read_thread]\n[Mentioned thread "B", threadId thr_b; read it with read_thread]\n');
  expect(mentionModelLines([{ kind: "file", id: "f", label: "x" }])).toBe("");
  const s = setup("md-mentions-personal-");
  const personal = s.env.agentStore.getOrCreatePersonalThread();
  const side = s.env.agentStore.createSideChatThread();
  const m = mention(s.open.id, "Parser error messages");
  expect(mentionModelLines(resolveMentions(s.deps, s.receiving.id, [m])))
    .toBe(`[Mentioned thread "Parser error messages", threadId ${s.open.id}; read it with read_thread]\n`);
  expect(mentionModelLines(resolveMentions(s.deps, personal.id, [m])))
    .toBe(`[Mentioned thread "Parser error messages", threadId ${s.open.id}; read it with threads (read)]\n`);
  expect(mentionModelLines(resolveMentions(s.deps, side.id, [m])))
    .toBe(`[Mentioned thread "Parser error messages", threadId ${s.open.id}; read it with threads (read)]\n`);
});

describe("the agents routes keep a sent message's mentions", () => {
  let env: StoresEnv | null = null;

  function setupRoutes() {
    env = freshStoresEnv("md-http-mentions-");
    const managerThreads = new ManagerThreadService({ agentStore: env.agentStore });
    const canvases = new CanvasStore(env.store.db, env.dir);
    const p1 = seedProject(env.projects, { name: "app-one", tmuxSessionName: "md-app-one" });
    const p2 = seedProject(env.projects, { name: "app-two", tmuxSessionName: "md-app-two" });
    const workerId = seedWorker(env.workers, p1, { name: "worker-one" });
    const learned = new LearnedSkillStore(env.store.db, () => new Set(["deploy-check", "manager-builtin", "user-manager-skill"]));
    const addLearned = (name: string, where: LearnedSkillWhere) => {
      const created = learned.create({ name, description: `How to ${name}`, body: `Body of ${name}`, where, by: "review" });
      if (!created.ok) throw new Error(created.message);
      return created.skill;
    };
    const globalLearned = addLearned("global-playbook", { scope: "user" });
    const p1Learned = addLearned("p1-runbook", { scope: "project", projectId: p1 });
    const p2Learned = addLearned("p2-runbook", { scope: "project", projectId: p2 });
    const archivedLearned = addLearned("old-playbook", { scope: "user" });
    learned.change(archivedLearned.id, archivedLearned.revision, {
      status: "archived",
      archivedReason: "retired",
      change: "archive",
      by: "agent",
      reason: "retired"
    });
    const fileSkills: SkillEntry[] = [
      { name: "deploy-check", description: "Check rollout", scope: ["manager", "worker", "personal"], sourcePath: "/u/deploy-check/SKILL.md", loadBody: async () => "body", resolveReference: () => null },
      { name: "manager-builtin", description: "Manager built-in", scope: ["manager"], builtIn: true, sourcePath: "/b/manager-builtin/SKILL.md", loadBody: async () => "body", resolveReference: () => null },
      { name: "user-manager-skill", description: "User manager skill", scope: ["manager"], sourcePath: "/u/user-manager-skill/SKILL.md", loadBody: async () => "body", resolveReference: () => null }
    ];
    const skills = new SkillRegistry([fileSkills]);
    skills.attachLearned({
      store: learned,
      projectName: (id) => env!.projects.getById(id)?.name ?? null,
      projectIdsOfThread: () => [],
      projectIdByName: (name) => env!.projects.listActive().find((p) => p.name === name)?.id ?? null
    });
    const app = buildAgentsTestApp({
      agentStore: env.agentStore,
      canvases,
      skills,
      workers: env.workers,
      wakeScheduler: NOOP_WAKE,
      scopes: buildTestScopes(env.workers),
      managerThreads
    });
    const target = env.agentStore.createManagerThread("Parser error messages");
    const receiving = env.agentStore.createManagerThread("Docs overhaul");
    const personal = env.agentStore.getOrCreatePersonalThread();
    return { env, app, target, receiving, personal, canvases, skills, workerId, globalLearned, p1Learned, p2Learned, archivedLearned };
  }
  const lastMessage = (s: ReturnType<typeof setupRoutes>, threadId: string) => s.env.agentStore.getActiveMessages(threadId).at(-1)!;

  test("a message keeps a mention of a canvas that is there, not of one gone", async () => {
    const s = setupRoutes();
    const canvas = s.canvases.create({ title: "Thumbnail cache report", scope: "manager", scopeId: null, threadId: s.target.id });
    const valid = { kind: "canvas", id: canvas.id, label: "Thumbnail cache report" };
    const res = await postJson(s.app, API_PATHS.agentThreadMessages(s.receiving.id), {
      content: "Check @Thumbnail cache report against @Gone",
      mentions: [valid, { kind: "canvas", id: "cnv_gone0000000", label: "Gone" }]
    });
    expect(res.status).toBe(202);
    expect(mentionsOf(lastMessage(s, s.receiving.id).content)).toEqual([valid]);
  });

  test("skill mentions honor file scope rules, learned status, and modelLine formatting", async () => {
    const s = setupRoutes();
    // Personal agent reads non-builtin manager skills and available learned skills,
    // but not manager-only built-in skills or archived learned skills.
    const personalRes = await postJson(s.app, API_PATHS.agentThreadMessages(s.personal.id), {
      content: "Run @deploy-check @user-manager-skill @manager-builtin @global-playbook @p2-runbook @old-playbook",
      mentions: [
        { kind: "skill", id: "deploy-check", label: "deploy-check" },
        { kind: "skill", id: "user-manager-skill", label: "user-manager-skill" },
        { kind: "skill", id: "manager-builtin", label: "manager-builtin" },
        { kind: "skill", id: "global-playbook", label: "global-playbook" },
        { kind: "skill", id: "p2-runbook", label: "p2-runbook" },
        { kind: "skill", id: "old-playbook", label: "old-playbook" }
      ]
    });
    expect(personalRes.status).toBe(202);
    const personalMentions = mentionsOf(lastMessage(s, s.personal.id).content);
    expect(personalMentions.map((m) => m.id)).toEqual(["deploy-check", "user-manager-skill", "global-playbook", "p2-runbook"]);
    // Model line always references the validated skill id.
    expect(mentionModelLines([{ kind: "skill", id: "deploy-check", label: "spoofed" }]))
      .toBe('[Mentioned skill "deploy-check"; load and follow it with skill({ action: "read", name: "deploy-check" }) before proceeding]\n');

    // New manager thread creation also resolves @skill mentions on its first message.
    const createdRes = await postJson(s.app, API_ROUTES.agentManagerThreads, {
      content: "Start with @manager-builtin and @p1-runbook",
      mentions: [
        { kind: "skill", id: "manager-builtin", label: "manager-builtin" },
        { kind: "skill", id: "p1-runbook", label: "p1-runbook" }
      ]
    });
    expect(createdRes.status).toBe(201);
    const createdBody = createdRes.body as { thread: { id: string } };
    expect(mentionsOf(lastMessage(s, createdBody.thread.id).content).map((m) => m.id)).toEqual(["manager-builtin", "p1-runbook"]);
  });

  test("worker message route keeps readable skills (including same-project learned) and drops other-project skills and non-skill mentions", async () => {
    const s = setupRoutes();
    const canvas = s.canvases.create({ title: "Report", scope: "manager", scopeId: null, threadId: s.target.id });
    const res = await postJson(s.app, `${API_PATHS.agentWorker(s.workerId)}/messages`, {
      content: "Follow @deploy-check @global-playbook @p1-runbook @p2-runbook @manager-builtin @Parser error messages @Report",
      mentions: [
        { kind: "skill", id: "deploy-check", label: "deploy-check" },
        { kind: "skill", id: "global-playbook", label: "global-playbook" },
        { kind: "skill", id: "p1-runbook", label: "p1-runbook" },
        { kind: "skill", id: "p2-runbook", label: "p2-runbook" },
        { kind: "skill", id: "manager-builtin", label: "manager-builtin" },
        { kind: "skill", id: "old-playbook", label: "old-playbook" },
        { kind: "thread", id: s.target.id, label: "Parser error messages" },
        { kind: "canvas", id: canvas.id, label: "Report" }
      ]
    });
    expect(res.status).toBe(202);
    const workerThread = s.env.agentStore.getThreadByScope("worker", s.workerId)!;
    expect(mentionsOf(lastMessage(s, workerThread.id).content)).toEqual([
      { kind: "skill", id: "deploy-check", label: "deploy-check" },
      { kind: "skill", id: "global-playbook", label: "global-playbook" },
      { kind: "skill", id: "p1-runbook", label: "p1-runbook" }
    ]);
  });

});

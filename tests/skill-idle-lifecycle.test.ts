import { afterEach, expect, test } from "bun:test";
import {
  LearnedSkillStore
} from "../src/server/modules/skills/learned-skill-store.js";
import {
  createSkillScopeActivityCounter, UNUSED_TIDY_DAYS, UNUSED_TIDY_MIN_ACTIVE_DAYS
} from "../src/server/modules/skills/skill-activity.js";
import { renderTidyOpening } from "../src/server/modules/skills/skill-tidy-input.js";
import { createSkillTidy } from "../src/server/modules/skills/skill-tidy.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv, seedProject } from "./helpers/fixtures.js";
import { runCleanups } from "./helpers/cleanup.js";

const DAY_MS = 86_400_000;
afterEach(() => runCleanups());

function makeEnv(startIso = "2026-01-01T08:00:00.000Z") {
  const stores = freshStoresEnv("md-skill-idle-");
  let clock = Date.parse(startIso);
  const now = () => new Date(clock);
  const skills = new LearnedSkillStore(stores.store.db, () => new Set(), now);
  const counter = createSkillScopeActivityCounter(stores.store.db);

  const addProject = (name: string) => {
    const projectId = seedProject(stores.projects, { name, tmuxSessionName: `md-${name}` });
    const at = now().toISOString();
    const workerId = `wkr_${projectId}`;
    const threadId = `thr_${projectId}`;
    stores.store.db.prepare(
      `insert into workers (id, project_id, name, mode, tmux_window_name, ownership, created_at, updated_at)
       values (?, ?, ?, 'shared-cwd', ?, 'app', ?, ?)`
    ).run(workerId, projectId, `${name}-worker`, `${name}-win`, at, at);
    stores.store.db.prepare(
      `insert into agent_threads (id, scope, scope_id, created_at, updated_at) values (?, 'worker', ?, ?, ?)`
    ).run(threadId, workerId, at, at);
    return { projectId, workerId, threadId };
  };

  const addPersonalThread = () => {
    const at = now().toISOString();
    stores.store.db.prepare(
      `insert into agent_threads (id, scope, scope_id, created_at, updated_at) values ('thr_personal', 'personal', null, ?, ?)`
    ).run(at, at);
    return "thr_personal";
  };

  let wakeSeq = 0;
  const recordWake = (threadId: string, atIso: string) => {
    stores.store.db.prepare(
      `insert into agent_wakes (id, thread_id, reason, status, started_at, finished_at)
       values (?, ?, 'user', 'completed', ?, ?)`
    ).run(`wake_${++wakeSeq}`, threadId, atIso, atIso);
  };

  return {
    dir: stores.dir,
    agentStore: stores.agentStore,
    store: stores.store,
    skills,
    counter,
    now,
    tick: (ms: number) => { clock += ms; },
    setNow: (iso: string) => { clock = Date.parse(iso); },
    addProject,
    addPersonalThread,
    recordWake
  };
}

test("tidyDue wakes up once when a skill crosses 30d active idle or a dormant project resumes", () => {
  const env = makeEnv("2026-01-01T08:00:00.000Z");
  const proj = env.addProject("alpha");
  const sk = env.skills.create({
    name: "alpha-old",
    description: "Old alpha steps.",
    body: "1. Do old thing.",
    where: { scope: "project", projectId: proj.projectId },
    by: "review",
    reason: "Created."
  });
  expect(sk.ok).toBe(true);

  // Initial tidy runs on day 1 with 0 changes.
  const r1 = env.skills.startTidy("mock", "m");
  env.skills.finishTidy(r1.id, { status: "succeeded", changes: 0, reason: "Nothing." });

  // Advance to day 35 with alpha completely dormant -> tidyDue stays false.
  env.tick((UNUSED_TIDY_DAYS + 5) * DAY_MS);
  expect(env.skills.tidyDue({ activeDaysSince: env.counter.activeDaysSince })).toBe(false);

  // Project resumes and accumulates 5 active days -> tidyDue becomes true!
  for (let i = 1; i <= UNUSED_TIDY_MIN_ACTIVE_DAYS; i++) {
    env.recordWake(proj.threadId, new Date(env.now().getTime() + i * DAY_MS).toISOString());
  }
  env.tick((UNUSED_TIDY_MIN_ACTIVE_DAYS + 1) * DAY_MS);
  expect(env.skills.tidyDue({ activeDaysSince: env.counter.activeDaysSince })).toBe(true);

  // Tidy reviews and decides to keep it (0 changes). Next week, must NOT re-trigger for the same skill.
  const r2 = env.skills.startTidy("mock", "m");
  env.skills.finishTidy(r2.id, { status: "succeeded", changes: 0, reason: "Kept rare runbook." });
  env.tick(8 * DAY_MS);
  expect(env.skills.tidyDue({ activeDaysSince: env.counter.activeDaysSince })).toBe(false);
});

test("createSkillTidy annotates 30d+ active idle candidates vs dormant project skills in its opening prompt", async () => {
  const env = makeEnv("2026-01-01T08:00:00.000Z");
  const active = env.addProject("active-app");
  const paused = env.addProject("paused-app");

  env.skills.create({
    name: "active-idle-skill",
    description: "Unused in active project.",
    body: "1. Step.",
    where: { scope: "project", projectId: active.projectId },
    by: "review",
    reason: "Created."
  });
  env.skills.create({
    name: "paused-idle-skill",
    description: "Unused in paused project.",
    body: "1. Step.",
    where: { scope: "project", projectId: paused.projectId },
    by: "review",
    reason: "Created."
  });

  for (let i = 1; i <= 8; i++) {
    env.recordWake(active.threadId, new Date(Date.parse("2026-01-01T08:00:00.000Z") + i * 2 * DAY_MS).toISOString());
  }
  env.tick(35 * DAY_MS);

  const model = createMockLLM(
    [{ toolCalls: [{ toolCallId: "tc1", toolName: "finish", args: { reason: "Checked." } }], finishReason: "tool-calls" }],
    { mode: "stream" }
  );
  const recorder = new AgentLlmCallRecorder({
    store: env.store,
    provider: "mock",
    model: "mock-1",
    baseURL: "",
    apiMode: "streamText"
  });
  const tidy = createSkillTidy({
    store: env.skills,
    candidates: () => [{ provider: "mock", modelName: "mock-1", model, recorder }],
    lookupTools: () => [],
    projects: () => [
      { id: active.projectId, name: "active-app" },
      { id: paused.projectId, name: "paused-app" }
    ],
    projectName: (id) => (id === active.projectId ? "active-app" : "paused-app"),
    activeDaysSince: env.counter.activeDaysSince,
    now: env.now
  });
  await tidy.run();

  const opening = JSON.stringify(model.calls[0] ?? "");
  expect(opening).toContain("active-idle-skill");
  expect(opening).toContain("idle 35d across 8 active days — idle review candidate");
  expect(opening).toContain("paused-idle-skill");
  expect(opening).toContain("idle 35d (project paused-app dormant: 0 active days — keep unless obsolete)");

  // Direct renderTidyOpening check for optional idleNote formatting.
  const rendered = renderTidyOpening({
    available: [{
      name: "demo",
      description: "Desc.",
      where: "global",
      revision: 1,
      uses30: 0,
      uses90: 0,
      lastUsedAt: null,
      lastChangedAt: "2026-01-01T00:00:00.000Z",
      lines: 5,
      idleNote: "idle 35d across 8 active days — idle review candidate"
    }],
    archived: []
  });
  expect(rendered).toContain("; idle 35d across 8 active days — idle review candidate)");
});

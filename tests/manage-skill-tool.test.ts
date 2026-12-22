import { afterEach, expect, test } from "bun:test";
import { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import { buildSkillTool } from "../src/server/modules/skills/skill-tool.js";
import { LearnedSkillStore, type LearnedSkillWhere } from "../src/server/modules/skills/learned-skill-store.js";
import { projectIdsOfThread } from "../src/server/modules/task-board/work-ran-in.js";
import type { SkillEntry } from "../src/server/modules/skills/skill-loader.js";
import type { ToolContext } from "../src/server/modules/agent/tool-registry.js";
import type { NotifyRequest } from "../src/server/modules/notifications/notification-service.js";
import { freshStoresEnv, seedProject } from "./helpers/fixtures.js";
import { runCleanups } from "./helpers/cleanup.js";

afterEach(() => runCleanups());

const GLOBAL: LearnedSkillWhere = { scope: "user" };

function setup() {
  const env = freshStoresEnv("md-manage-skill-");
  const project = seedProject(env.projects, { name: "bakery", tmuxSessionName: "md-bk" });
  const learned = new LearnedSkillStore(env.store.db, () => new Set(["house-style"]));
  const sent: NotifyRequest[] = [];
  const fileSkill: SkillEntry = { name: "house-style", description: "The house style.", scope: ["manager", "worker"], sourcePath: "/fake/SKILL.md", loadBody: async () => "file body", resolveReference: () => null };
  const registry = new SkillRegistry([[fileSkill]]);
  registry.attachLearned({
    store: learned,
    projectName: (id) => env.projects.getById(id)?.name ?? null,
    projectIdByName: (name) => env.projects.listActive().find((p) => p.name === name)?.id ?? null,
    projectIdsOfThread: projectIdsOfThread({ workersStore: env.workers }),
    notify: (request) => { sent.push(request); }
  });
  const made = learned.create({ name: "release-steps", description: "Cut a release.", body: "1. Tag.\n2. Build.\n3. Ship.", where: GLOBAL, by: "review" });
  if (!made.ok) throw new Error(made.message);
  const ctx = { threadId: "thr_m", wakeId: "w", scope: { kind: "manager", managerDir: "/tmp", projectWorkingDirs: [] } } as unknown as ToolContext;
  const tool = buildSkillTool(registry, "personal");
  const load = () => tool.handler({ action: "read", name: "release-steps" }, ctx);
  return { env, project, learned, registry, sent, skill: made.skill, ctx, load, update: tool };
}

test("patch and rewrite can add, update, and remove on-demand references atomically, and revert restores them", async () => {
  const { learned, skill, ctx, load, update } = setup();
  await load();
  // Patch references only (without changing body).
  expect(await update.handler({
    name: "release-steps",
    action: "patch",
    references: [{ path: "troubleshooting.md", content: "Check cert chain." }, { path: "ci.md", content: "Retry on 503." }],
    reason: "Add reference docs."
  }, ctx)).toMatchObject({ revision: 2 });
  expect(learned.references(skill.id)).toEqual([
    { path: "ci.md", content: "Retry on 503." },
    { path: "troubleshooting.md", content: "Check cert chain." }
  ]);
  // Patch body + update one ref + delete another in one call.
  expect(await update.handler({
    name: "release-steps",
    action: "patch",
    old_text: "3. Ship.",
    new_text: "3. Ship (see troubleshooting.md on failure).",
    references: [{ path: "troubleshooting.md", content: "Check cert chain and clock." }, { path: "ci.md", content: null }],
    reason: "Link troubleshooting and drop obsolete ci ref."
  }, ctx)).toMatchObject({ revision: 3 });
  expect(learned.references(skill.id)).toEqual([{ path: "troubleshooting.md", content: "Check cert chain and clock." }]);
  // Duplicate reference path in one call is refused.
  expect(await update.handler({
    name: "release-steps",
    action: "patch",
    references: [{ path: "dup.md", content: "a" }, { path: "dup.md", content: "b" }],
    reason: "dup"
  }, ctx)).toEqual({ error: "Duplicate reference path in one call: dup.md" });
  // Revert restores revision 2's references and body.
  expect(await update.handler({ name: "release-steps", action: "revert", reason: "Undo." }, ctx)).toMatchObject({ revision: 4 });
  expect(learned.get(skill.id)?.body).toBe("1. Tag.\n2. Build.\n3. Ship.");
  expect(learned.references(skill.id)).toEqual([
    { path: "ci.md", content: "Retry on 503." },
    { path: "troubleshooting.md", content: "Check cert chain." }
  ]);
});

test("a text change of a skill not loaded, loaded at an older revision, or given another revision, is refused", async () => {
  const { learned, skill, ctx, load, update } = setup();
  const edit = { name: "release-steps", action: "patch", old_text: "1. Tag.", new_text: "1. Tag it.", reason: "x" } as const;
  expect(await update.handler(edit, ctx)).toEqual({ error: 'Load the skill with `skill` (`action: "read"`) first; you can only edit a skill you loaded in this conversation.' });
  await load();
  expect(await update.handler({ ...edit, revision: 2 }, ctx)).toEqual({ error: "The skill changed since you loaded it. Load it again." });
  learned.change(skill.id, 1, { body: "changed elsewhere", change: "patch", by: "review" });
  expect(await update.handler(edit, ctx)).toEqual({ error: "The skill changed since you loaded it. Load it again." });
});

test("patch needs its passage, once, and rewrite its body", async () => {
  const { ctx, load, update } = setup();
  await load();
  expect(await update.handler({ name: "release-steps", action: "patch", reason: "x" }, ctx)).toEqual({ error: "Give `old_text`." });
  expect(await update.handler({ name: "release-steps", action: "rewrite", body: " ", reason: "x" }, ctx)).toEqual({ error: "Give `body`." });
  expect(await update.handler({ name: "release-steps", action: "patch", old_text: "4. Nope.", new_text: "x", reason: "x" }, ctx)).toEqual({ error: "The passage was not found in the skill, or it occurs more than once." });
  expect(await update.handler({ name: "release-steps", action: "patch", old_text: ". ", new_text: "x", reason: "x" }, ctx)).toEqual({ error: "The passage was not found in the skill, or it occurs more than once." });
  expect(await update.handler({ name: "release-steps", action: "rewrite", body: "a\n".repeat(501), reason: "x" }, ctx)).toEqual({ error: "The skill would be longer than 500 lines or 40,000 characters." });
});

test("revert undoes the last change; revert to a revision brings that text back", async () => {
  const { learned, skill, ctx, load, update } = setup();
  learned.change(skill.id, 1, { body: "two", change: "patch", by: "review" });
  learned.change(skill.id, 2, { body: "three", change: "patch", by: "review" });
  expect(await update.handler({ name: "release-steps", action: "revert", reason: "The user asked." }, ctx)).toMatchObject({ revision: 4 });
  expect(learned.get(skill.id)?.body).toBe("two");
  expect(await update.handler({ name: "release-steps", action: "revert", to_revision: 1, reason: "The user asked." }, ctx)).toMatchObject({ revision: 5 });
  expect(learned.get(skill.id)?.body).toBe("1. Tag.\n2. Build.\n3. Ship.");
  expect(await update.handler({ name: "release-steps", action: "revert", to_revision: 99, reason: "x" }, ctx)).toEqual({ error: "The skill has no revision 99." });
  void load;
});

test("archive, restore and move write a revision each; an archived skill is not edited; an unknown project is refused", async () => {
  const { learned, skill, ctx, load, update } = setup();
  await load();
  expect(await update.handler({ name: "release-steps", action: "archive", reason: "The user asked." }, ctx)).toMatchObject({ status: "archived" });
  expect(learned.get(skill.id)?.archivedReason).toBe("The user asked.");
  expect(await update.handler({ name: "release-steps", action: "patch", old_text: "1. Tag.", new_text: "x", reason: "x" }, ctx)).toEqual({ error: "This skill is archived: restore it first." });
  expect(await update.handler({ name: "release-steps", action: "restore", reason: "The user asked." }, ctx)).toMatchObject({ status: "available" });
  expect(await update.handler({ name: "release-steps", action: "move", scope: "bakery", reason: "Only this project releases so." }, ctx)).toMatchObject({ scope: "project bakery" });
  expect(await update.handler({ name: "release-steps", action: "move", reason: "x" }, ctx)).toEqual({ error: "Give `scope`." });
  expect(await update.handler({ name: "release-steps", action: "move", scope: null, reason: "x" }, ctx)).toEqual({ error: "Give `scope`." });
  expect(await update.handler({ name: "release-steps", action: "move", scope: "nowhere", reason: "x" }, ctx)).toEqual({ error: "There is no project named nowhere." });
  expect(await update.handler({ name: "release-steps", action: "move", scope: "global", reason: "Every project does it so." }, ctx)).toMatchObject({ scope: "global" });
  expect(learned.versions(skill.id).map((v) => v.change).slice(0, 4)).toEqual(["move", "move", "restore", "archive"]);
});

test("a file skill is refused, and an unknown one is unknown", async () => {
  const { ctx, update } = setup();
  expect(await update.handler({ name: "house-style", action: "archive", reason: "x" }, ctx)).toEqual({ error: "This skill is a file the user maintains. Tell the user what should change." });
  expect(await update.handler({ name: "no-such-skill", action: "archive", reason: "x" }, ctx)).toEqual({ error: "Unknown skill: no-such-skill" });
});

test("only archiving sends a news notice; routine edits, moves, restores and non-archiving reverts stay quiet", async () => {
  const { sent, skill, ctx, load, update } = setup();
  await load();
  await update.handler({ name: "release-steps", action: "patch", old_text: "3. Ship.", new_text: "3. Ship to all.", reason: "Ship means all nodes." }, ctx);
  await update.handler({ name: "release-steps", action: "rewrite", body: "1. Tag.\n2. Ship to all.", reason: "Shorter." }, ctx);
  await update.handler({ name: "release-steps", action: "move", scope: "bakery", reason: "Only bakery." }, ctx);
  await update.handler({ name: "release-steps", action: "archive", reason: "The user asked." }, ctx);
  await update.handler({ name: "release-steps", action: "restore", reason: "The user asked." }, ctx);
  // Reverting a restore puts the skill back into archived, so that notifies again.
  await update.handler({ name: "release-steps", action: "revert", reason: "Keep archived." }, ctx);
  // Reverting back to an available revision restores without notifying.
  await update.handler({ name: "release-steps", action: "revert", to_revision: 1, reason: "Back to start." }, ctx);
  expect(sent.map((n) => [n.title, n.text, n.level, n.source])).toEqual([
    ["Skill archived: release-steps", "The user asked.", "news", "system"],
    ["Skill archived: release-steps", "Keep archived.", "news", "system"]
  ]);
  expect(sent[0]!.matter).toEqual({ key: `skill:${skill.id}:5`, link: `/memory?view=skills&skill=${skill.id}&revision=5` });
  expect(sent[1]!.matter).toEqual({ key: `skill:${skill.id}:7`, link: `/memory?view=skills&skill=${skill.id}&revision=7` });
});

test("a restore with a new text is a text change: it needs the skill loaded at its current revision", async () => {
  const { learned, skill, ctx, load, update } = setup();
  await load();
  // Another writer changes and archives it after this conversation loaded it.
  learned.change(skill.id, 1, { body: "1. Tag.\n2. Build.\n3. Ship.\n4. Their step.", change: "patch", by: "review" });
  learned.change(skill.id, 2, { status: "archived", archivedReason: "Old.", change: "archive", by: "review" });
  expect(await update.handler({ name: "release-steps", action: "restore", revision: 1, body: "1. Tag.", reason: "x" }, ctx)).toEqual({ error: "The skill changed since you loaded it. Load it again." });
  expect(learned.get(skill.id)?.body).toContain("4. Their step.");
  // Restored as it is, it needs no load.
  expect(await update.handler({ name: "release-steps", action: "restore", reason: "The user asked." }, ctx)).toMatchObject({ status: "available" });
});

import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LearnedSkillStore, type LearnedSkillWhere } from "../src/server/modules/skills/learned-skill-store.js";
import { buildTidyTools, TIDY_TOOL_ERRORS, type TidyState } from "../src/server/modules/skills/skill-tidy-tools.js";
import { REVIEW_TOOL_ERRORS } from "../src/server/modules/skills/skill-review-tools.js";
import { SKILL_TOOL_DESCRIPTIONS } from "../src/server/modules/skills/skill-tool-schema.js";
import { testStore } from "./helpers/test-store.js";

const opened: Array<() => void> = [];
afterEach(() => { while (opened.length) opened.pop()!(); });

const PROJECT = { id: "proj_one", name: "project-1" };

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "md-skill-tidy-tools-"));
  const store = testStore(dir);
  const skills = new LearnedSkillStore(store.db, () => new Set());
  opened.push(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const state: TidyState = { readRevisions: new Map(), staged: [], finished: null };
  const tools = buildTidyTools({ store: skills, projects: () => [PROJECT], projectName: (id) => (id === PROJECT.id ? PROJECT.name : null), lookupTools: [] }, state);
  const call = (name: string, args: unknown) => tools.find((t) => t.name === name)!.handler(args as never, {} as never) as Promise<Record<string, unknown>>;
  const make = (name: string, where: LearnedSkillWhere = { scope: "user" }, references?: Record<string, string>) => {
    const made = skills.create({ name, description: `The ${name} work.`, body: `1. Do ${name}.`, ...(references ? { references } : {}), where, by: "review", reason: "Created." });
    if (!made.ok) throw new Error(made.message);
    return made.skill;
  };
  return { skills, state, tools, call, make };
}

test("a merge stages the survivor's new text and the others archived into it; each must have been read at its revision", async () => {
  const { skills, state, call, make } = setup();
  const a = make("release-steps");
  const b = make("release-notes");
  const merge = { action: "merge", name: "release-steps", revision: 1, absorbed: [{ name: "release-notes", revision: 1 }], body: "1. Notes.\n2. Tag.", reason: "Both cover a release." };
  expect(await call("skill", merge)).toEqual({ error: REVIEW_TOOL_ERRORS.notRead });
  await call("skill", { action: "read", name: "release-steps" });
  await call("skill", { action: "read", name: "release-notes" });
  expect((await call("skill", merge)).error).toBeUndefined();
  expect(state.staged).toEqual([{ kind: "merge", survivor: { skillId: a.id, baseRevision: 1 }, absorbed: [{ skillId: b.id, baseRevision: 1 }], body: "1. Notes.\n2. Tag.", reason: "Both cover a release." }]);
  const c = make("nightly-check");
  await call("skill", { action: "read", name: "nightly-check" });
  skills.change(c.id, 1, { body: "1. Check.", change: "patch", by: "agent", reason: "Shorter." });
  expect(await call("skill", { action: "rewrite", name: "nightly-check", revision: 1, body: "1. Look.", reason: "Plainer." })).toEqual({ error: REVIEW_TOOL_ERRORS.stale });
});

test("tidy can read references via action=read with path and stage rewrite/merge with references", async () => {
  const { state, call, make } = setup();
  const a = make("release-steps", { scope: "user" }, { "old-errors.md": "Legacy error notes." });
  const loaded = await call("skill", { action: "read", name: "release-steps" });
  expect(loaded.references).toEqual([{ path: "old-errors.md", chars: 19 }]);
  expect(await call("skill", { action: "read", name: "release-steps", path: "old-errors.md" })).toEqual({
    name: "release-steps",
    path: "old-errors.md",
    revision: 1,
    content: "Legacy error notes."
  });
  const staged = await call("skill", {
    action: "rewrite",
    name: "release-steps",
    revision: 1,
    body: "1. Build.\n2. Ship.",
    references: [{ path: "troubleshooting.md", content: "Check cert chain." }, { path: "old-errors.md", content: null }],
    reason: "Split troubleshooting into references."
  });
  expect(staged.error).toBeUndefined();
  expect(state.staged).toEqual([{
    kind: "rewrite",
    skillId: a.id,
    baseRevision: 1,
    body: "1. Build.\n2. Ship.",
    references: { "troubleshooting.md": "Check cert chain.", "old-errors.md": null },
    reason: "Split troubleshooting into references."
  }]);
});

test("a skill is changed at most once in a tidy, at most five changes, and only available skills", async () => {
  const { skills, state, call, make } = setup();
  const names = ["s-one", "s-two", "s-three", "s-four", "s-five", "s-six", "s-seven"];
  const made = names.map((n) => make(n));
  skills.change(made[6]!.id, 1, { status: "archived", archivedReason: "Old.", change: "archive", by: "agent", reason: "Old." });
  for (const n of names) await call("skill", { action: "read", name: n });
  expect((await call("skill", { action: "rewrite", name: "s-one", revision: 1, body: "1. One.", reason: "Plainer." })).error).toBeUndefined();
  expect((await call("skill", { action: "rewrite", name: "s-one", revision: 1, body: "1. Again.", reason: "Plainer still." })).error).toBeUndefined();
  expect(state.staged).toHaveLength(1);
  expect(state.staged[0]).toMatchObject({ kind: "rewrite", body: "1. Again.", reason: "Plainer still." });
  expect(await call("skill", { action: "merge", name: "s-two", revision: 1, absorbed: [{ name: "s-one", revision: 1 }], body: "x", reason: "Same work." })).toEqual({ error: TIDY_TOOL_ERRORS.once });
  expect(await call("skill", { action: "rewrite", name: "s-seven", revision: 2, body: "1. Back.", reason: "Plainer." })).toEqual({ error: TIDY_TOOL_ERRORS.notAvailable });
  for (const n of ["s-two", "s-three", "s-four", "s-five"]) {
    expect((await call("skill", { action: "archive", name: n, revision: 1, reason: "No longer right." })).error).toBeUndefined();
  }
  expect(await call("skill", { action: "rewrite", name: "s-six", revision: 1, body: "1. Six.", reason: "Plainer." })).toEqual({ error: TIDY_TOOL_ERRORS.limit });
  expect((await call("skill", { action: "rewrite", name: "s-two", revision: 1, body: "1. Two.", reason: "Plainer, not archived." })).error).toBeUndefined();
  expect(state.staged.map((c) => c.kind)).toEqual(["rewrite", "rewrite", "archive", "archive", "archive"]);
});

test("move takes global or an active project's name", async () => {
  const { state, call, make } = setup();
  make("deploy-check");
  make("check-ovens", { scope: "project", projectId: PROJECT.id });
  await call("skill", { action: "read", name: "deploy-check" });
  await call("skill", { action: "read", name: "check-ovens" });
  expect(await call("skill", { action: "move", name: "deploy-check", revision: 1, scope: "project-9", reason: "It is that project's." })).toEqual({ error: TIDY_TOOL_ERRORS.noProject("project-9") });
  expect((await call("skill", { action: "move", name: "deploy-check", revision: 1, scope: "project-1", reason: "It is that project's." })).error).toBeUndefined();
  expect((await call("skill", { action: "move", name: "check-ovens", revision: 1, scope: "global", reason: "Not one project's." })).error).toBeUndefined();
  expect(state.staged.map((c) => (c.kind === "move" ? c.where : null))).toEqual([{ scope: "project", projectId: PROJECT.id }, { scope: "user" }]);
});

test("the tidy is offered unified skill and finish", () => {
  const { tools } = setup();
  expect(Object.fromEntries(tools.map((t) => [t.name, t.description]))).toEqual({
    skill: SKILL_TOOL_DESCRIPTIONS.tidy,
    finish: "End the tidy with one sentence on what you changed, or why nothing needed to change."
  });
  expect(TIDY_TOOL_ERRORS.once).toBe("You can change this skill once in this tidy; call again on the skill whose change you are replacing.");
});

test("a merge or rewrite that only adds is staged, and told to fold it into its step", async () => {
  const { state, call, make } = setup();
  make("release-steps");
  await call("skill", { action: "read", name: "release-steps" });
  const grown = "1. Do release-steps.\n- Check A.\n- Check B.\n- Check C.\n- Check D.\n- Check E.";
  const result = await call("skill", { action: "rewrite", name: "release-steps", revision: 1, body: grown, reason: "More checks." });
  expect(result.advice).toEqual([
    "This change only adds to the skill: fold what it teaches into the step it corrects or adds to, and take out what that step no longer needs.",
    "To do it otherwise, call `skill` again on this skill: that replaces this change."
  ]);
  expect(state.staged).toHaveLength(1);
});

import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LearnedSkillStore, type LearnedSkillWhere } from "../src/server/modules/skills/learned-skill-store.js";
import { testStore } from "./helpers/test-store.js";

const opened: Array<() => void> = [];
afterEach(() => { while (opened.length) opened.pop()!(); });

const GLOBAL: LearnedSkillWhere = { scope: "user" };
const P1: LearnedSkillWhere = { scope: "project", projectId: "proj_one" };
function fresh(fileSkills: string[] = [], at = "2026-11-16T08:00:00.000Z") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "md-learned-skills-"));
  const store = testStore(dir);
  let clock = Date.parse(at);
  const skills = new LearnedSkillStore(store.db, () => new Set(fileSkills), () => new Date(clock));
  opened.push(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { skills, db: store.db, tick: (ms = 1000) => { clock += ms; } };
}

const make = (s: LearnedSkillStore, name = "release-steps", where: LearnedSkillWhere = GLOBAL, body = "1. Tag.\n2. Build.") => {
  const made = s.create({ name, description: "Cut a release.", body, where, by: "review", reason: "Created." });
  if (!made.ok) throw new Error(made.message);
  return made.skill;
};

test("names are lowercase-hyphen, unique, and never a file skill's", () => {
  const { skills } = fresh(["canvas-design"]);
  const bad = skills.create({ name: "Bad Name", description: "x", body: "x", where: GLOBAL, by: "review" });
  expect(bad.ok ? null : [bad.error, bad.message]).toEqual(["invalid", "A name is lowercase letters, digits and hyphens, at most 64 characters."]);
  make(skills, "release-steps");
  const twice = skills.create({ name: "release-steps", description: "x", body: "x", where: P1, by: "review" });
  expect(twice.ok ? null : [twice.error, twice.message]).toEqual(["name_taken", "A skill with this name already exists."]);
  const file = skills.create({ name: "canvas-design", description: "x", body: "x", where: GLOBAL, by: "review" });
  expect(file.ok ? null : [file.error, file.message]).toEqual(["name_taken", "A skill file has this name."]);
  expect(skills.create({ name: "a".repeat(65), description: "x", body: "x", where: GLOBAL, by: "review" }).ok).toBe(false);
});

test("revert without a revision undoes the newest change; of a create it archives the skill", () => {
  const { skills } = fresh();
  const skill = make(skills);
  skills.change(skill.id, 1, { body: "changed", change: "patch", by: "agent" });
  const back = skills.revert(skill.id, { by: "agent", threadId: "thr_n", reason: "The user asked." });
  expect(back.ok && [back.skill.revision, back.skill.body]).toEqual([3, "1. Tag.\n2. Build."]);
  expect(skills.versions(skill.id)[0]!.change).toBe("revert");
  const other = make(skills, "only-created");
  const gone = skills.revert(other.id, { by: "agent", reason: "The user asked." });
  expect(gone.ok && [gone.skill.status, gone.skill.revision]).toEqual(["archived", 2]);
});

test("interrupted reviews are closed at start", () => {
  const { skills } = fresh();
  const run = skills.requestReview({ threadId: "thr_w", requestedBy: "thr_m", focus: "x", fromSeq: 1, toSeq: 2 });
  skills.startReview(run.id, "mock", "mock-model");
  expect(skills.closeInterruptedReviews()).toBe(1);
  expect(skills.review(run.id)?.status).toBe("failed");
});

test("pruning keeps which skills an action touched: a revert stays blocked by a later change past the kept revisions", () => {
  const { skills } = fresh();
  const a = make(skills, "skill-a");
  const b = make(skills, "skill-b");
  skills.change(a.id, 1, { body: "merged", change: "merge", by: "tidy", changeId: "chg_long" });
  skills.change(b.id, 1, { status: "archived", change: "merge", by: "tidy", changeId: "chg_long" });
  // b moves on far enough that the merge's own revision of b is no longer kept.
  skills.change(b.id, 2, { status: "available", change: "restore", by: "agent" });
  for (let r = 3; r < 33; r++) skills.change(b.id, r, { body: `b ${r}`, change: "patch", by: "agent" });
  expect(skills.versions(b.id).some((v) => v.revision === 2)).toBe(false);
  const blocked = skills.revert(a.id, { by: "agent", reason: "The user asked." });
  expect(blocked.ok ? null : blocked.error).toBe("blocked");
});

const DAY = 86_400_000;

// The weekly tidy of all learned skills: due when none has run and a skill
// exists; a day after one that changed anything (more may be left), or
// failed; after one that changed nothing, seven days after it began once a
// skill changed since.

test("a tidy is due when none has run and a skill exists; after one that changed nothing, seven days and a change since", () => {
  const { skills, tick } = fresh();
  expect(skills.tidyDue()).toBe(false);
  const skill = make(skills);
  expect(skills.tidyDue()).toBe(true);
  tick();
  const run = skills.startTidy("mock", "mock-model");
  expect(skills.tidyDue()).toBe(false);
  skills.finishTidy(run.id, { status: "succeeded", changes: 0, reason: "Nothing." });
  tick(7 * DAY);
  // No change since: nothing to tidy.
  expect(skills.tidyDue()).toBe(false);
  skills.change(skill.id, 1, { body: "1. Tag.", change: "patch", by: "review", reason: "Shorter." });
  expect(skills.tidyDue()).toBe(true);
  const next = skills.startTidy("mock", "mock-model");
  expect(skills.tidyDue()).toBe(false);
  skills.finishTidy(next.id, { status: "succeeded", changes: 0, reason: "Nothing." });
  tick();
  skills.change(skill.id, 2, { body: "1. Tag.\n2. Push.", change: "patch", by: "agent", reason: "A step." });
  tick(7 * DAY - 2000);
  expect(skills.tidyDue()).toBe(false);
  tick(1000);
  expect(skills.tidyDue()).toBe(true);
});

test("a tidy's changes stay listed with it after its revisions are pruned", () => {
  const { skills } = fresh();
  const skill = make(skills);
  const run = skills.startTidy("mock", "mock-model");
  skills.change(skill.id, 1, { body: "1. Tag.", change: "rewrite", by: "tidy", runId: run.id, reason: "One step." });
  skills.finishTidy(run.id, { status: "succeeded", changes: 1, reason: "Rewrote release-steps.", changed: [{ skillId: skill.id, revision: 2 }] });
  for (let revision = 2; revision < 40; revision++) skills.change(skill.id, revision, { body: `1. Tag ${revision}.`, change: "patch", by: "agent", reason: "A step." });
  expect(skills.history(skill.id).some((v) => v.revision === 2)).toBe(false);
  expect(skills.recentTidies(1)[0]?.changed).toEqual([{ skillId: skill.id, revision: 2 }]);
});

test("a tidy left running by a stopped server is closed failed", () => {
  const { skills } = fresh();
  make(skills);
  const run = skills.startTidy("mock", "mock-model");
  expect(skills.closeInterruptedTidies()).toBe(1);
  expect(skills.recentTidies(1)[0]).toMatchObject({ id: run.id, status: "failed" });
});

test("references are stored, validated, versioned atomically, pruned with revisions, and restored on revert", () => {
  const { skills } = fresh();
  // Validation: bad paths, empty content, oversized content, >10 files.
  for (const badPath of ["../escape.md", "sub/dir.md", ".hidden.md", "Upper.md", "a..b.md", "a".repeat(65)]) {
    const res = skills.create({ name: "bad-ref", description: "x", body: "x", references: { [badPath]: "ok" }, where: GLOBAL, by: "review" });
    expect(res.ok ? null : res.error).toBe("invalid");
  }
  expect(skills.create({ name: "empty-ref", description: "x", body: "x", references: { "a.md": "   " }, where: GLOBAL, by: "review" }).ok).toBe(false);
  expect(skills.create({ name: "huge-ref", description: "x", body: "x", references: { "a.md": "x".repeat(20_001) }, where: GLOBAL, by: "review" }).ok).toBe(false);
  const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`ref-${i}.md`, `content ${i}`]));
  expect(skills.create({ name: "too-many", description: "x", body: "x", references: eleven, where: GLOBAL, by: "review" }).ok).toBe(false);

  // Create with initial references.
  const made = skills.create({
    name: "deploy-flow",
    description: "Deploy safely.",
    body: "1. Build.\n2. Ship.",
    references: { "errors.md": "Error 503: retry.", "rollback.md": "Revert tag." },
    where: GLOBAL,
    by: "review"
  });
  if (!made.ok) throw new Error(made.message);
  const id = made.skill.id;
  expect(skills.referenceCount(id)).toBe(2);
  expect(skills.references(id)).toEqual([
    { path: "errors.md", content: "Error 503: retry." },
    { path: "rollback.md", content: "Revert tag." }
  ]);
  expect(skills.versionReferences(id, 1)).toEqual(skills.references(id));

  // Update one, add one, delete one in revision 2.
  const rev2 = skills.change(id, 1, {
    references: { "errors.md": "Error 503: retry twice.", "ci.md": "Check queue.", "rollback.md": null },
    change: "patch",
    by: "agent"
  });
  expect(rev2.ok).toBe(true);
  expect(skills.references(id)).toEqual([
    { path: "ci.md", content: "Check queue." },
    { path: "errors.md", content: "Error 503: retry twice." }
  ]);
  expect(skills.versionReferences(id, 2)).toEqual(skills.references(id));

  // Exceeding 10 references on an existing skill fails without changing anything.
  const nineMore = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`extra-${i}.md`, `x ${i}`]));
  expect(skills.change(id, 2, { references: nineMore, change: "patch", by: "agent" }).ok).toBe(false);
  expect(skills.get(id)?.revision).toBe(2);

  // Revert to revision 1 restores revision 1's exact reference snapshot (deleting ci.md, bringing back rollback.md).
  const reverted = skills.revert(id, { toRevision: 1, by: "agent", reason: "Back to rev 1." });
  expect(reverted.ok).toBe(true);
  expect(skills.references(id)).toEqual([
    { path: "errors.md", content: "Error 503: retry." },
    { path: "rollback.md", content: "Revert tag." }
  ]);

  // Pruning trims learned_skill_version_references alongside learned_skill_versions (keeping rev 1 + latest 30).
  for (let r = 3; r <= 35; r++) {
    const ch = skills.change(id, r, { body: `rev ${r + 1}`, change: "patch", by: "agent" });
    if (!ch.ok) throw new Error(ch.message);
  }
  expect(skills.version(id, 1)).not.toBeNull();
  expect(skills.versionReferences(id, 1)).toHaveLength(2);
  expect(skills.version(id, 5)).toBeNull();
  expect(skills.versionReferences(id, 5)).toEqual([]);
  expect(skills.versionReferences(id, 36)).toHaveLength(2);
});

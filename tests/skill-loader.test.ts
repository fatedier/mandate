import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadSkillsFromDir } from "../src/server/modules/skills/skill-loader.js";
import { bootstrapSkills, resolveSkillsDirs } from "../src/server/runtime/skills-bootstrap.js";
import { tempDir } from "./helpers/temp.js";
function writeSkill(root: string, dirName: string, content: string): void {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), content, "utf8");
}

test("loadSkillsFromDir: resolveReference rejects path traversal", async () => {
  const root = tempDir("mandate-skills-test-");
  writeSkill(
    root,
    "with-refs",
    `---
name: with-refs
description: ok
---

body`
  );
  fs.mkdirSync(path.join(root, "with-refs", "references"));

  // A sibling file outside references/ — must not be reachable
  fs.writeFileSync(path.join(root, "with-refs", "secret.md"), "no peeking", "utf8");

  const [skill] = await loadSkillsFromDir(root);
  expect(skill!.resolveReference("../secret.md")).toBe(null);
  expect(skill!.resolveReference("/etc/passwd")).toBe(null);
});

test("resolveSkillsDirs: config's extra folders are read as given, a relative one inside the data dir", () => {
  const dataDir = tempDir("mandate-skills-data-");
  const dirs = resolveSkillsDirs({ builtinSkillsDir: "/opt/builtins", dataDir, extraDirs: ["/srv/team-skills", "more-skills"] });
  expect(dirs).toEqual({
    builtinSkillsDir: "/opt/builtins",
    userSkillsDir: path.join(dataDir, "skills"),
    extraSkillsDirs: ["/srv/team-skills", path.join(dataDir, "more-skills")]
  });
});

test("resolveSkillsDirs: a folder written from the home directory (~/) is read there, as the data dir is", () => {
  const dirs = resolveSkillsDirs({ builtinSkillsDir: "/opt/builtins", dataDir: "/srv/data", extraDirs: ["~/team-skills"] });
  expect(dirs.extraSkillsDirs).toEqual([path.join(os.homedir(), "team-skills")]);
});

test("bootstrapSkills: a skill is the user's only inside the data dir's skills folder, not one that starts the same", async () => {
  const data = tempDir("mandate-skills-source-");
  const builtins = path.join(data, "builtins");
  fs.mkdirSync(builtins);
  writeSkill(path.join(data, "skills"), "mine", "---\nname: mine\ndescription: the user's own\n---\nbody\n");
  writeSkill(path.join(data, "skills-team"), "shared", "---\nname: shared\ndescription: a team folder\n---\nbody\n");
  const { list } = await bootstrapSkills(resolveSkillsDirs({ builtinSkillsDir: builtins, dataDir: data, extraDirs: ["skills-team"] }));
  expect(Object.fromEntries(list().filter((s) => s.name === "mine" || s.name === "shared").map((s) => [s.name, s.source]))).toEqual({ mine: "user", shared: "extra" });
});

test("bootstrapSkills: updateExtraDirs rescans newly added and removed folders live", async () => {
  const data = tempDir("mandate-skills-live-");
  const builtins = path.join(data, "builtins");
  const extraDir = path.join(data, "team-skills");
  fs.mkdirSync(builtins);
  writeSkill(extraDir, "team-guide", "---\nname: team-guide\ndescription: team handbook\n---\nbody\n");

  const skills = await bootstrapSkills(resolveSkillsDirs({ builtinSkillsDir: builtins, dataDir: data, extraDirs: [] }));
  expect(skills.list().some((s) => s.name === "team-guide")).toBe(false);

  await skills.updateExtraDirs([extraDir]);
  expect(skills.list().some((s) => s.name === "team-guide" && s.source === "extra")).toBe(true);

  await skills.updateExtraDirs([]);
  expect(skills.list().some((s) => s.name === "team-guide")).toBe(false);
});

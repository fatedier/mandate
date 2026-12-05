import { expect, test } from "bun:test";
import { skillChangeNotice, unusedSkillsArchivedNotice } from "../src/server/modules/skills/learned-skill-notices.js";

test("skillChangeNotice formats learned and archived news notices linked to that revision", () => {
  const learned = skillChangeNotice("learned", { id: "lsk_a", name: "release-steps", revision: 1 }, "First release.");
  expect([learned.title, learned.text, learned.level, learned.source, learned.matter]).toEqual([
    "Skill learned: release-steps",
    "First release.",
    "news",
    "system",
    { key: "skill:lsk_a:1", link: "/memory?view=skills&skill=lsk_a&revision=1" }
  ]);
  const archived = skillChangeNotice("archived", { id: "lsk_a", name: "release-steps", revision: 3 }, "Superseded.");
  expect([archived.title, archived.text, archived.matter]).toEqual([
    "Skill archived: release-steps",
    "Superseded.",
    { key: "skill:lsk_a:3", link: "/memory?view=skills&skill=lsk_a&revision=3" }
  ]);
});

test("the 60-day rule's day is one notice: how many it archived, which ones, linked to the Skills view", () => {
  const one = unusedSkillsArchivedNotice([{ id: "lsk_a", name: "release-steps" }], "2026-11-17");
  expect([one.title, one.text, one.level, one.matter?.link]).toEqual(["1 unused skill archived", "release-steps", "news", "/memory?view=skills"]);
  const two = unusedSkillsArchivedNotice([{ id: "lsk_a", name: "release-steps" }, { id: "lsk_b", name: "recon-steps" }], "2026-11-17");
  expect([two.title, two.text]).toEqual(["2 unused skills archived", "release-steps, recon-steps"]);
  expect(two.matter?.key).toBe("skills-unused:2026-11-17");
});

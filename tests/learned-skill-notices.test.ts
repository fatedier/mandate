import { expect, test } from "bun:test";
import { skillChangeNotice } from "../src/server/modules/skills/learned-skill-notices.js";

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

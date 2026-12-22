import { expect, test } from "bun:test";
import { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import type { SkillEntry } from "../src/server/modules/skills/skill-loader.js";

function entry(over: Partial<SkillEntry>): SkillEntry {
  return {
    name: "x",
    description: "desc",
    scope: ["manager", "worker"],
    sourcePath: "/fake/SKILL.md",
    loadBody: async () => "body",
    resolveReference: () => null,
    ...over
  };
}

test("SkillRegistry: renderManifest contains one bullet per visible skill", () => {
  const r = new SkillRegistry([[
    entry({ name: "a", description: "first", scope: ["manager"] }),
    entry({ name: "b", description: "second", scope: ["manager", "worker"] })
  ]]);
  const manifest = r.renderManifest("manager");
  expect(manifest).toMatch(/<available-skills>/);
  expect(manifest).toMatch(/- a: first/);
  expect(manifest).toMatch(/- b: second/);
  expect(manifest).toMatch(/<\/available-skills>/);
});

test("SkillRegistry: maybeRefresh skips when within throttle window, fires past it", async () => {
  let callCount = 0;
  const r = new SkillRegistry();
  r.setLoaders([
    async () => { callCount++; return []; }
  ]);
  await r.maybeRefresh(1000);   // first call: lastRefreshMs is "now" from constructor → skip
  expect(callCount).toBe(0);
  await r.maybeRefresh(0);      // throttle 0 → always fires
  expect(callCount).toBe(1);
  await r.maybeRefresh(60_000); // immediately after a refresh → skip
  expect(callCount).toBe(1);
});

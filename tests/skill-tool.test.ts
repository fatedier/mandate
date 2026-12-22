import { expect, test } from "bun:test";
import { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import { buildSkillTool } from "../src/server/modules/skills/skill-tool.js";
import type { SkillEntry } from "../src/server/modules/skills/skill-loader.js";
import type { ToolContext } from "../src/server/modules/agent/tool-registry.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "./helpers/temp.js";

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

const fakeCtx: ToolContext = {
  threadId: "t", wakeId: "w",
  scope: { kind: "manager", managerDir: "/tmp", projectWorkingDirs: [] }
};

const refusals: {
  name: string;
  skills: SkillEntry[];
  call: (registry: SkillRegistry) => Promise<unknown>;
  error: RegExp;
}[] = [
  {
    name: "skill read: unknown name returns error",
    skills: [],
    call: (r) => buildSkillTool(r, "manager").handler({ action: "read", name: "nope" }, fakeCtx),
    error: /Unknown skill: nope/
  },
  {
    name: "skill read: out-of-scope name returns error, even though name exists",
    skills: [entry({ name: "manager-only", scope: ["manager"] })],
    call: (r) => buildSkillTool(r, "worker").handler({ action: "read", name: "manager-only" }, fakeCtx),
    error: /Unknown skill: manager-only/
  },
  {
    name: "skill read reference: unknown skill returns error",
    skills: [],
    call: (r) => buildSkillTool(r, "manager").handler({ action: "read", name: "nope", path: "x.md" }, fakeCtx),
    error: /Unknown skill: nope/
  },
  {
    name: "skill read reference: out-of-scope skill returns error",
    skills: [entry({ name: "wkr-only", scope: ["worker"] })],
    call: (r) => buildSkillTool(r, "manager").handler({ action: "read", name: "wkr-only", path: "x.md" }, fakeCtx),
    error: /Unknown skill: wkr-only/
  },
  {
    name: "skill read reference: missing reference returns error",
    skills: [entry({ name: "with-refs", scope: ["manager"], resolveReference: () => null })],
    call: (r) => buildSkillTool(r, "manager").handler({ action: "read", name: "with-refs", path: "missing.md" }, fakeCtx),
    error: /Reference not found/
  }
];

test.each(refusals)("$name", async ({ skills, call, error }) => {
  const result = await call(new SkillRegistry([skills])) as { error: string };
  expect(result.error).toMatch(error);
});

test("skill read reference: rejects oversized file-skill references", async () => {
  const tmp = tempDir("skill-ref-big-");
  const refPath = path.join(tmp, "huge.md");
  fs.writeFileSync(refPath, "x".repeat(300 * 1024), "utf8");

  const r = new SkillRegistry([[entry({
    name: "huge-ref",
    scope: ["manager"],
    resolveReference: (rel) => (rel === "huge.md" ? refPath : null)
  })]]);
  const def = buildSkillTool(r, "manager");
  const result = await def.handler({ action: "read", name: "huge-ref", path: "huge.md" }, fakeCtx) as { error: string };
  expect(result.error).toMatch(/too large/);
});

test("skill read reference: accepts both bare path and references/-prefixed path for file skills", async () => {
  const tmp = tempDir("skill-ref-prefix-");
  const refPath = path.join(tmp, "sections.md");
  fs.writeFileSync(refPath, "# Sections\nAll 11 sections.", "utf8");

  const r = new SkillRegistry([[entry({
    name: "mandate-settings",
    scope: ["manager"],
    resolveReference: (rel) => (rel === "sections.md" ? refPath : null)
  })]]);
  const def = buildSkillTool(r, "manager");
  const bare = await def.handler({ action: "read", name: "mandate-settings", path: "sections.md" }, fakeCtx);
  const prefixed = await def.handler({ action: "read", name: "mandate-settings", path: "references/sections.md" }, fakeCtx);
  expect(bare).toBe("# Sections\nAll 11 sections.");
  expect(prefixed).toBe(bare);
});

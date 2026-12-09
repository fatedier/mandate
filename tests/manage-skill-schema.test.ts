import { expect, test } from "bun:test";
import { z } from "zod";
import { SKILL_TOOL_NAME } from "../src/server/modules/skills/skill-shared.js";
import {
  AGENT_SKILL_ACTIONS,
  AGENT_SKILL_PARAMS,
  REVIEW_SKILL_ACTIONS,
  REVIEW_SKILL_PARAMS,
  SKILL_TOOL_DESCRIPTIONS,
  TIDY_SKILL_ACTIONS,
  TIDY_SKILL_PARAMS,
  WORKER_SKILL_ACTIONS,
  WORKER_SKILL_PARAMS
} from "../src/server/modules/skills/skill-tool-schema.js";

test("each caller of the unified skill tool gets only its actions and parameters", () => {
  expect(SKILL_TOOL_NAME).toBe("skill");
  expect([...WORKER_SKILL_ACTIONS]).toEqual(["read"]);
  expect([...AGENT_SKILL_ACTIONS]).toEqual(["read", "patch", "rewrite", "revert", "archive", "restore", "move", "review"]);
  expect([...REVIEW_SKILL_ACTIONS]).toEqual(["read", "create", "patch", "rewrite", "restore"]);
  expect([...TIDY_SKILL_ACTIONS]).toEqual(["read", "merge", "rewrite", "move", "archive"]);

  expect(Object.keys(WORKER_SKILL_PARAMS.shape).sort()).toEqual(["action", "name", "path"]);
  expect(Object.keys(AGENT_SKILL_PARAMS.shape).sort()).toEqual([
    "action", "body", "description", "focus", "name", "new_text", "old_text", "path", "reason", "references", "revision", "scope", "thread", "to_revision"
  ]);
  expect(Object.keys(REVIEW_SKILL_PARAMS.shape).sort()).toEqual([
    "action", "body", "description", "name", "new_text", "old_text", "path", "reason", "references", "revision", "scope"
  ]);
  expect(Object.keys(TIDY_SKILL_PARAMS.shape).sort()).toEqual([
    "absorbed", "action", "body", "description", "name", "path", "reason", "references", "revision", "scope"
  ]);

  expect(WORKER_SKILL_PARAMS.safeParse({ action: "read", name: "a" }).success).toBe(true);
  expect(WORKER_SKILL_PARAMS.safeParse({ action: "patch", name: "a" }).success).toBe(false);
  expect(AGENT_SKILL_PARAMS.safeParse({ action: "review", focus: "keep deploy rule" }).success).toBe(true);
  expect(REVIEW_SKILL_PARAMS.safeParse({ action: "merge", name: "a", reason: "x" }).success).toBe(false);
  expect(REVIEW_SKILL_PARAMS.safeParse({ action: "read", name: "a", path: "errors.md" }).success).toBe(true);
  expect(TIDY_SKILL_PARAMS.safeParse({
    action: "rewrite",
    name: "a",
    body: "short",
    references: [{ path: "errors.md", content: "details" }, { path: "old.md", content: null }],
    reason: "split"
  }).success).toBe(true);
});

test("references schema uses an array of objects (never z.record) so strict JSON Schema generation succeeds", () => {
  for (const schema of [WORKER_SKILL_PARAMS, AGENT_SKILL_PARAMS, REVIEW_SKILL_PARAMS, TIDY_SKILL_PARAMS]) {
    const json = z.toJSONSchema(schema) as { properties?: Record<string, { type?: string; items?: { type?: string; properties?: Record<string, unknown> } }> };
    if (json.properties?.references) {
      expect(json.properties.references.type).toBe("array");
      expect(json.properties.references.items?.type).toBe("object");
      expect(Object.keys(json.properties.references.items?.properties ?? {}).sort()).toEqual(["content", "path"]);
    }
  }
  expect(SKILL_TOOL_DESCRIPTIONS.worker).toContain("reference");
  expect(SKILL_TOOL_DESCRIPTIONS.agent).toContain("review");
  expect(SKILL_TOOL_DESCRIPTIONS.review).toContain("references");
  expect(SKILL_TOOL_DESCRIPTIONS.tidy).toContain("references");
});

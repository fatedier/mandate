import { expect, test } from "bun:test";
import { z } from "zod";
import {
  AGENT_SKILL_PARAMS, REVIEW_SKILL_PARAMS, SKILL_TOOL_DESCRIPTIONS, TIDY_SKILL_PARAMS, WORKER_SKILL_PARAMS
} from "../src/server/modules/skills/skill-tool-schema.js";

type JsonSchemaNode = {
  type?: string;
  description?: string;
  anyOf?: JsonSchemaNode[];
  items?: { type?: string; properties?: Record<string, unknown> };
};

function unwrapNullable(node: JsonSchemaNode): JsonSchemaNode {
  if (!Array.isArray(node.anyOf)) return node;
  return node.anyOf.find((branch) => branch.type !== "null") ?? node;
}

test("references schema uses an array of objects (never z.record) so strict JSON Schema generation succeeds", () => {
  for (const schema of [WORKER_SKILL_PARAMS, AGENT_SKILL_PARAMS, REVIEW_SKILL_PARAMS, TIDY_SKILL_PARAMS]) {
    const json = z.toJSONSchema(schema) as { properties?: Record<string, JsonSchemaNode> };
    if (json.properties?.references) {
      const refSchema = unwrapNullable(json.properties.references);
      expect(refSchema.type).toBe("array");
      expect(refSchema.items?.type).toBe("object");
      expect(Object.keys(refSchema.items?.properties ?? {}).sort()).toEqual(["content", "path"]);
    }
  }
  expect(SKILL_TOOL_DESCRIPTIONS.worker).toContain("reference");
  expect(SKILL_TOOL_DESCRIPTIONS.agent).toContain("review");
  expect(SKILL_TOOL_DESCRIPTIONS.review).toContain("references");
  expect(SKILL_TOOL_DESCRIPTIONS.tidy).toContain("references");
});

test("non-create skill schemas omit `create` from field descriptions and accept null for unused optional fields", () => {
  for (const schema of [WORKER_SKILL_PARAMS, AGENT_SKILL_PARAMS, TIDY_SKILL_PARAMS]) {
    const json = z.toJSONSchema(schema) as { properties?: Record<string, JsonSchemaNode> };
    for (const prop of Object.values(json.properties ?? {})) {
      expect(prop.description ?? "").not.toMatch(/\bcreate\b/i);
    }
  }
  expect(WORKER_SKILL_PARAMS.safeParse({ action: "read", name: "mandate-settings", path: null }).success).toBe(true);
  expect(AGENT_SKILL_PARAMS.safeParse({
    action: "read",
    name: "mandate-settings",
    path: null,
    description: null,
    body: null,
    old_text: null,
    new_text: null,
    revision: null,
    references: null,
    to_revision: null,
    scope: null,
    reason: null,
    focus: null,
    thread: null
  }).success).toBe(true);

  const descriptionsOf = (schema: z.ZodType) => {
    const json = z.toJSONSchema(schema) as { properties?: Record<string, JsonSchemaNode> };
    return Object.fromEntries(Object.entries(json.properties ?? {}).map(([k, v]) => [k, v.description ?? ""]));
  };
  const agentDesc = descriptionsOf(AGENT_SKILL_PARAMS);
  expect(agentDesc.description).not.toMatch(/\bmerge\b/i);
  expect(agentDesc.body).not.toMatch(/\bmerge\b/i);

  const tidyDesc = descriptionsOf(TIDY_SKILL_PARAMS);
  expect(tidyDesc.body).not.toMatch(/\bpatch\b/i);
  expect(tidyDesc.body).not.toMatch(/\brestore\b/i);

  const reviewDesc = descriptionsOf(REVIEW_SKILL_PARAMS);
  expect(reviewDesc.description).not.toMatch(/\bmerge\b/i);
  expect(reviewDesc.scope).not.toMatch(/\bmove\b/i);
});

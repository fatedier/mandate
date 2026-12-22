import { z } from "zod";
import { CALL_TOOL_NAME, DESCRIBE_TOOLS_NAME } from "../../../shared/deferred-tools.js";
import { callToolParams, describeToolsParams } from "./tools/deferred-tools-schema.js";
import type { RegisteredToolDefinition } from "./tool-registry.js";
import { sanitizeToolJsonSchema } from "./tool-set.js";

/** Low-frequency tools deferred behind `describe_tools` + `call_tool` per scope.
 *  Keeps the top-level `tools` list 100% static so KV prompt caches never
 *  invalidate, while leaving interactive lookup tools (`chat_history`, worker
 *  `web_fetch`) as direct top-level tools so models do not fall back to slow
 *  filesystem grepping. */
export const DEFERRED_PERSONAL_TOOLS: ReadonlySet<string> = new Set([
  "schedules",
  "settings",
  "secrets",
  "calendar",
  "bookmarks",
  "notify",
  "subagent",
  "questions",
  "projects",
  "stop_task",
  "list_tasks"
]);

export const DEFERRED_MANAGER_TOOLS: ReadonlySet<string> = new Set([
  "secrets",
  "questions",
  "subagent",
  "stop_task",
  "list_tasks",
  "read_thread",
  "dismiss_work_item"
]);

export const DEFERRED_WORKER_TOOLS: ReadonlySet<string> = new Set([
  "subagent",
  "secrets",
  "stop_task",
  "list_tasks"
]);

const CATALOG_FIRST_SENTENCE_MAX = 110;
const DIRECT_READ_ACTIONS: ReadonlySet<string> = new Set(["list", "get", "read"]);

function toCleanJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  try {
    const raw = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
    delete raw.$schema;
    sanitizeToolJsonSchema(raw);
    return raw;
  } catch {
    return { type: "object", properties: {} };
  }
}

function firstSentence(description: string): string {
  const flat = description.replace(/\s+/g, " ").trim();
  const match = /^(.+?[.!?])(?:\s|$)/.exec(flat);
  const sentence = match ? match[1]! : flat;
  if (sentence.length <= CATALOG_FIRST_SENTENCE_MAX) return sentence;
  const max = CATALOG_FIRST_SENTENCE_MAX - 1;
  const cut = sentence.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  const trimmed = lastSpace >= Math.floor(max / 2) ? cut.slice(0, lastSpace) : cut;
  return `${trimmed.trimEnd()}…`;
}

/** Auto-extracts exact action enum values from the real Zod schema so the
 *  deferred tool catalog can never drift from actual parameter validation. */
function schemaActionSummary(schema: z.ZodType<unknown>): string {
  const raw = toCleanJsonSchema(schema);
  const props = raw.properties && typeof raw.properties === "object"
    ? (raw.properties as Record<string, Record<string, unknown>>)
    : null;
  const actionEnum = props?.action?.enum;
  if (Array.isArray(actionEnum)) {
    const actions = actionEnum.filter((v): v is string => typeof v === "string");
    if (actions.length > 0) {
      // Prove zero-arg readability directly against the real Zod schema (including superRefine).
      const directRead = actions.find(
        (action) => DIRECT_READ_ACTIONS.has(action) && schema.safeParse({ action }).success
      );
      const actionList = `actions: ${actions.join("/")}`;
      if (directRead) {
        return `${actionList}; direct read ok: {action:"${directRead}"}`;
      }
      return actionList;
    }
  }
  if (schema.safeParse({}).success && (!props || Object.keys(props).length === 0)) {
    return "no args: {}";
  }
  return "";
}

/** Formats one deferred tool's full description and sanitized JSON Schema for
 *  `describe_tools` responses and validation-error self-healing hints. */
export function formatDeferredToolSpec(def: Pick<RegisteredToolDefinition, "name" | "description" | "parameters">): string {
  const schema = toCleanJsonSchema(def.parameters);
  return `### Tool: ${def.name}\nDescription: ${def.description}\nInput JSON Schema:\n${JSON.stringify(schema)}`;
}

/** Renders the concise catalog embedded inside `describe_tools`'s description. */
export function renderDeferredToolCatalog(defs: readonly RegisteredToolDefinition[]): string {
  return defs
    .map((def) => {
      const summary = firstSentence(def.description);
      const hint = schemaActionSummary(def.parameters);
      return hint ? `- ${def.name}: ${summary} (${hint})` : `- ${def.name}: ${summary}`;
    })
    .join("\n");
}

export function buildDescribeToolsDescription(defs: readonly RegisteredToolDefinition[]): string {
  return [
    "Load full descriptions and input JSON Schemas for one or more infrequent Mandate tools (batch multiple names in one call).",
    "Call this before complex or write actions; simple zero-arg reads noted below can be called directly with call_tool.",
    "Available deferred tools:",
    renderDeferredToolCatalog(defs)
  ].join("\n");
}

export const CALL_TOOL_DESCRIPTION =
  "Execute a deferred Mandate tool listed in describe_tools by name with its arguments object. " +
  "Call describe_tools first before complex or write actions; simple zero-arg reads listed in describe_tools can be called directly.";

export const DEFERRED_DESCRIBE_SCHEMA_KEY = "agent/deferred-tools.describeToolsParams";
export const DEFERRED_CALL_SCHEMA_KEY = "agent/deferred-tools.callToolParams";

export function makeDescribeToolsDefinition(defs: readonly RegisteredToolDefinition[]): RegisteredToolDefinition {
  return {
    name: DESCRIBE_TOOLS_NAME,
    description: buildDescribeToolsDescription(defs),
    parameters: describeToolsParams,
    schemaKey: DEFERRED_DESCRIBE_SCHEMA_KEY,
    handler: async () => {
      // Dispatched directly by ToolDispatcher so availability is read live.
      throw new Error(`${DESCRIBE_TOOLS_NAME} must be dispatched through ToolDispatcher`);
    }
  };
}

export function makeCallToolDefinition(): RegisteredToolDefinition {
  return {
    name: CALL_TOOL_NAME,
    description: CALL_TOOL_DESCRIPTION,
    parameters: callToolParams,
    schemaKey: DEFERRED_CALL_SCHEMA_KEY,
    handler: async () => {
      // Dispatched directly by ToolDispatcher so target validation, spooling,
      // and error self-healing specs apply consistently.
      throw new Error(`${CALL_TOOL_NAME} must be dispatched through ToolDispatcher`);
    }
  };
}

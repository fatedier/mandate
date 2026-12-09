import type { z } from "zod";
import { ToolDispatcher, ToolRegistry, type ToolDefinition } from "../agent/tool-registry.js";
import type { WrappedDispatcher } from "../../runtime/scope.js";
import { isRecord } from "../../../shared/guards.js";
import {
  HANDOFF_TOOL_DESCRIPTION,
  HANDOFF_TOOL_NAME
} from "./voice-texts.js";
import {
  voiceHandoffParams,
  voiceReadonlyAlarmsParams,
  voiceReadonlyCalendarParams,
  voiceReadonlyCanvasParams,
  voiceReadonlyMemoryParams,
  voiceReadonlyProjectsParams,
  voiceReadonlySchedulesParams,
  voiceReadonlyTaskBoardParams,
  voiceReadonlyThreadsParams,
  voiceReadonlyWorkersParams
} from "./voice-tools-schema.js";

/** Standalone read-only tools permitted inside Layer 2 (strict read/write split). */
export const VOICE_READONLY_STANDALONE_TOOLS: ReadonlySet<string> = new Set([
  "waiting_on_you",
  "read_plan",
  "chat_history",
  "web_search",
  "web_fetch"
]);

/** Multi-action tools wrapped with narrowed read-only schemas and hard runtime action filters. */
const READONLY_MULTI_ACTION_SPECS: Record<
  string,
  { allowedActions: ReadonlySet<string>; parameters: z.ZodType; description: string }
> = {
  threads: {
    allowedActions: new Set(["list", "read"]),
    description: "List active or archived threads, or read recent messages from one thread (read-only).",
    parameters: voiceReadonlyThreadsParams
  },
  task_board: {
    allowedActions: new Set(["list", "read"]),
    description: "List open tasks or read one task's details and comments (read-only).",
    parameters: voiceReadonlyTaskBoardParams
  },
  calendar: {
    allowedActions: new Set(["read"]),
    description: "Read calendar entries by id or date range (read-only).",
    parameters: voiceReadonlyCalendarParams
  },
  canvas: {
    allowedActions: new Set(["read", "outline"]),
    description: "Read a canvas or inspect its outline (read-only).",
    parameters: voiceReadonlyCanvasParams
  },
  projects: {
    allowedActions: new Set(["list"]),
    description: "List all active projects in this Mandate instance, with worker counts (read-only).",
    parameters: voiceReadonlyProjectsParams
  },
  memory: {
    allowedActions: new Set(["search", "read"]),
    description: "Search Mandate's memory or read one memory, a project brief, or the user brief (read-only).",
    parameters: voiceReadonlyMemoryParams
  },
  workers: {
    allowedActions: new Set(["list", "status", "read"]),
    description: "List active workers, check a worker's status, or read recent messages from a worker thread (read-only).",
    parameters: voiceReadonlyWorkersParams
  },
  alarms: {
    allowedActions: new Set(["list"]),
    description: "List alarms scheduled on the personal thread (read-only).",
    parameters: voiceReadonlyAlarmsParams
  },
  schedules: {
    allowedActions: new Set(["list"]),
    description: "List the schedules: each one's status, when it is next due, its last outcome, failures in a row, and its duty thread (read-only).",
    parameters: voiceReadonlySchedulesParams
  }
};

const HANDOFF_DEDUPE_WINDOW_MS = 10_000;

export interface VoiceHandoffSubmitResult {
  handoffId: string;
  status: "started" | "queued";
}

export interface BuildVoiceAssistantToolsDeps {
  personalTools: readonly ToolDefinition[];
  personalDispatcher: WrappedDispatcher;
  onHandoff: (input: { request: string; context?: string }) => Promise<VoiceHandoffSubmitResult> | VoiceHandoffSubmitResult;
  now?: () => number;
}

function normalizeRequestKey(request: string): string {
  return request.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Builds the strict read-only tool registry + dispatcher for Layer 2
 *  (VoiceAssistantRunner), plus the single `handoff_to_personal` tool with a
 *  10-second normalized-request deduplication guard. */
export function buildVoiceAssistantTools(deps: BuildVoiceAssistantToolsDeps): {
  tools: ToolDefinition[];
  dispatcher: WrappedDispatcher;
} {
  const now = deps.now ?? (() => Date.now());
  const recentHandoffs = new Map<string, { at: number; result: VoiceHandoffSubmitResult }>();
  const personalByName = new Map(deps.personalTools.map((t) => [t.name, t]));
  const allowedTools: ToolDefinition[] = [];

  // 1. Multi-action read-only wrappers (each binds a named schema from voice-tools-schema.ts)
  const makeMultiHandler = (
    name: string,
    allowedActions: ReadonlySet<string>
  ): ToolDefinition["handler"] => async (args, ctx) => {
    const action = isRecord(args) && typeof args.action === "string" ? args.action : "";
    if (!allowedActions.has(action)) {
      throw new Error(`action "${action || "(none)"}" is not permitted in voice assistant; use ${HANDOFF_TOOL_NAME} instead`);
    }
    const forwarded = await deps.personalDispatcher.dispatch({ toolCallId: `voice_${name}`, toolName: name, args }, ctx);
    if (forwarded.isError) throw new Error(forwarded.error ?? `${name} failed`);
    return forwarded.result;
  };

  for (const [name, spec] of Object.entries(READONLY_MULTI_ACTION_SPECS)) {
    const base = personalByName.get(name);
    if (!base) continue;
    allowedTools.push({
      ...base,
      description: spec.description,
      parameters: spec.parameters,
      handler: makeMultiHandler(name, spec.allowedActions)
    });
  }

  // 2. Standalone read-only tools (reuse each tool's already-cataloged schema)
  for (const name of VOICE_READONLY_STANDALONE_TOOLS) {
    const base = personalByName.get(name);
    if (!base) continue;
    allowedTools.push({
      ...base,
      handler: async (args, ctx) => {
        const forwarded = await deps.personalDispatcher.dispatch({ toolCallId: `voice_${name}`, toolName: name, args }, ctx);
        if (forwarded.isError) throw new Error(forwarded.error ?? `${name} failed`);
        return forwarded.result;
      }
    });
  }

  // 3. Single write-side handoff tool to Layer 3 (Personal agent)
  const handoffTool: ToolDefinition<{ request: string; context?: string }> = {
    name: HANDOFF_TOOL_NAME,
    description: HANDOFF_TOOL_DESCRIPTION,
    parameters: voiceHandoffParams,
    handler: async (args) => {
      const request = args.request.trim();
      if (!request) throw new Error("request is required");
      const key = normalizeRequestKey(request);
      const t = now();
      for (const [k, v] of recentHandoffs) {
        if (t - v.at > HANDOFF_DEDUPE_WINDOW_MS) recentHandoffs.delete(k);
      }
      const existing = recentHandoffs.get(key);
      if (existing && t - existing.at <= HANDOFF_DEDUPE_WINDOW_MS) {
        return { ...existing.result, deduplicated: true };
      }
      const result = await deps.onHandoff({
        request,
        ...(args.context?.trim() ? { context: args.context.trim() } : {})
      });
      recentHandoffs.set(key, { at: t, result });
      return result;
    }
  };
  allowedTools.push(handoffTool);

  const registry = new ToolRegistry();
  for (const tool of allowedTools) registry.register(tool);
  const innerDispatcher = new ToolDispatcher(registry);
  const allowedNames = new Set(allowedTools.map((t) => t.name));

  const dispatcher: WrappedDispatcher = {
    registry: {
      get tools() { return registry.tools; },
      offeredSpecs: () => registry.offeredSpecs()
    },
    dispatch: async (call, ctx) => {
      if (!allowedNames.has(call.toolName)) {
        return { isError: true, error: `tool "${call.toolName}" is not available in voice assistant; use ${HANDOFF_TOOL_NAME}` };
      }
      const multi = READONLY_MULTI_ACTION_SPECS[call.toolName];
      if (multi) {
        const action = isRecord(call.args) && typeof call.args.action === "string" ? call.args.action : "";
        if (!multi.allowedActions.has(action)) {
          return {
            isError: true,
            error: `action "${action || "(none)"}" is not permitted in voice assistant; use ${HANDOFF_TOOL_NAME} instead`
          };
        }
      }
      return innerDispatcher.dispatch(call, ctx);
    }
  };

  return { tools: allowedTools, dispatcher };
}

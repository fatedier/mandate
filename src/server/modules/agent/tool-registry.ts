import { z } from "zod";
import type { ToolSet } from "ai";
import type { AgentScope as AgentToolScope } from "./tool-scope.js";
import type { WorkerRow } from "../workers/workers-store.js";
import type { ProjectRow } from "../projects/projects-store.js";
import type { TmuxClient } from "../../platform/tmux/tmux.js";
import type { Analyzer } from "../analysis/analyzer.js";
import type { PaneMetadataStore } from "../panes/pane-metadata-store.js";
import type { TmuxRuntime } from "../../runtime/runtimes/tmux-runtime.js";
import { maybeSpoolToolResult } from "./tool-output-spool.js";
import { errorText } from "../../../shared/error-text.js";
import { stallWatch } from "../../platform/diagnostics/stall-watch.js";
import { CALL_TOOL_NAME, DESCRIBE_TOOLS_NAME } from "../../../shared/deferred-tools.js";
import {
  CALL_TOOL_DESCRIPTION,
  formatDeferredToolSpec,
  makeCallToolDefinition,
  makeDescribeToolsDefinition
} from "./deferred-tools.js";
import { callToolParams, describeToolsParams } from "./tools/deferred-tools-schema.js";
import { toolSchemaKey } from "./tool-schema-catalog.js";
import { sdkTool, type OfferedToolSpec } from "./tool-set.js";

export type { OfferedToolSpec } from "./tool-set.js";

export interface ToolContext {
  threadId: string;
  wakeId: string;
  scope: AgentToolScope;
  worker?: WorkerRow;
  project?: ProjectRow;
  tmuxClient?: TmuxClient;
  analyzer?: Analyzer;
  paneRuntime?: TmuxRuntime;
  paneMetadata?: PaneMetadataStore;
  /** Aborts when the turn is stopped: a tool that runs long (bash) stops on
   *  it and throws TOOL_CALL_STOPPED. */
  signal?: AbortSignal;
  /** Optional UTF-8 byte cap for inline tool results on transports with
   *  tighter caps than native models (e.g. ACP/MCP). Tools that self-limit
   *  or track what was shown (`read`, `bash`, `read_pane`) respect it, and
   *  `ToolDispatcher` spools results exceeding it. */
  inlineResultMaxBytes?: number;
  /** Optional UTF-8 byte cap for the preview inside spooled tool outputs. */
  inlinePreviewMaxBytes?: number;
  /** When false, skip disk spooling and return full tool outputs inline (for tasks without a `read` tool). */
  spoolResults?: boolean;
}

/** What a call the turn's stop reached says: one stopped while it ran, and
 *  each one after it, which never ran. */
export const TOOL_CALL_STOPPED = "Stopped by user.";

export interface ToolDefinition<TParams = unknown, TResult = unknown> {
  name: string;
  description: string;
  parameters: z.ZodType<TParams>;
  handler: {
    bivarianceHack(args: TParams, ctx: ToolContext): Promise<TResult>;
  }["bivarianceHack"];
  /** Whether the tool is offered now. Read at every model step, so a tool
   *  that rests on a setting comes and goes with it. Absent: always. */
  available?: () => boolean;
}

export type RegisteredToolDefinition = Omit<ToolDefinition<unknown, unknown>, "parameters"> & {
  parameters: z.ZodType<unknown>;
  /** Its schema's key in the catalog (tool-schema-catalog.ts), when it is one of the catalog's. */
  schemaKey?: string;
};

export type WorkerToolContext = ToolContext & {
  worker: WorkerRow;
  project: ProjectRow;
  paneRuntime: TmuxRuntime;
  paneMetadata?: PaneMetadataStore;
  analyzer?: Analyzer;
  tmuxClient?: TmuxClient;
};

export function requireWorkerToolContext(ctx: ToolContext): WorkerToolContext {
  if (!ctx.worker || !ctx.project || !ctx.paneRuntime) {
    throw new Error("worker tool context is incomplete");
  }
  return ctx as WorkerToolContext;
}

export class ToolRegistry {
  private defs = new Map<string, RegisteredToolDefinition>();
  private allTools: ToolSet = {};
  private deferredNames = new Set<string>();
  /** The last offered surface handed out, with its availability key: the same
   *  object references stay intact while nothing comes or goes. */
  private offered: {
    key: string;
    tools: ToolSet;
    definitions: RegisteredToolDefinition[];
    specs: OfferedToolSpec[] | null;
  } | null = null;

  register<P, R>(def: ToolDefinition<P, R>): void {
    this.defs.set(def.name, {
      name: def.name,
      description: def.description,
      parameters: def.parameters as z.ZodType<unknown>,
      handler: (args, ctx) => def.handler(args as P, ctx),
      ...(def.available ? { available: def.available } : {}),
      ...withSchemaKey(def.parameters as z.ZodType<unknown>)
    });
    this.offered = null;
    this.allTools[def.name] = sdkTool(def.description, def.parameters as z.ZodType<unknown>);
  }

  /** Marks tool names to be hidden behind `describe_tools` + `call_tool` in
   *  the offered tool surface while keeping their handlers registered. */
  deferTools(names: Iterable<string>): void {
    for (const name of names) this.deferredNames.add(name);
    this.offered = null;
  }

  /** Whether `name` is configured as a deferred tool in this registry. */
  isDeferred(name: string): boolean {
    return this.deferredNames.has(name);
  }

  /** Every currently available underlying tool definition, including deferred
   *  tools, in registration order (used by non-wake-loop consumers like Voice). */
  get rawDefinitions(): RegisteredToolDefinition[] {
    return Array.from(this.defs.values()).filter(isAvailable);
  }

  /** Currently available tools that are deferred behind `describe_tools` + `call_tool`. */
  get deferredDefinitions(): RegisteredToolDefinition[] {
    if (this.deferredNames.size === 0) return [];
    return this.rawDefinitions.filter((def) => this.deferredNames.has(def.name));
  }

  private resolveOffered(): NonNullable<ToolRegistry["offered"]> {
    const raw = this.rawDefinitions;
    const key = raw.map((def) => `${this.deferredNames.has(def.name) ? "D" : "C"}:${def.name}`).join("\n");
    if (this.offered?.key === key) return this.offered;

    const core: RegisteredToolDefinition[] = [];
    const deferred: RegisteredToolDefinition[] = [];
    for (const def of raw) {
      if (this.deferredNames.has(def.name)) deferred.push(def);
      else core.push(def);
    }

    const definitions = deferred.length > 0
      ? [...core, makeDescribeToolsDefinition(deferred), makeCallToolDefinition()]
      : core;
    const tools: ToolSet = {};
    for (const def of core) tools[def.name] = this.allTools[def.name]!;
    if (deferred.length > 0) {
      const describeDef = definitions[definitions.length - 2]!;
      tools[DESCRIBE_TOOLS_NAME] = sdkTool(describeDef.description, describeToolsParams);
      tools[CALL_TOOL_NAME] = sdkTool(CALL_TOOL_DESCRIPTION, callToolParams);
    }

    let specs: OfferedToolSpec[] | null = [];
    for (const def of definitions) {
      if (!def.schemaKey) {
        specs = null;
        break;
      }
      specs.push({ name: def.name, description: def.description, schemaKey: def.schemaKey });
    }

    this.offered = { key, tools, definitions, specs };
    return this.offered;
  }

  /** The tools offered now, in registration order (core tools + deferred meta-tools). */
  get tools(): ToolSet {
    return this.resolveOffered().tools;
  }

  /** The tools offered now as specs, in the order of `tools`; null when one
   *  of them has a schema the catalog does not hold. */
  offeredSpecs(): OfferedToolSpec[] | null {
    return this.resolveOffered().specs;
  }

  /** An underlying tool that is available now; null for one that is not, which
   *  dispatch answers as an unknown tool. */
  getDefinition(name: string): RegisteredToolDefinition | null {
    const def = this.defs.get(name);
    return def && isAvailable(def) ? def : null;
  }

  /** An available deferred tool definition, or null if not deferred/available. */
  getDeferredDefinition(name: string): RegisteredToolDefinition | null {
    return this.deferredNames.has(name) ? this.getDefinition(name) : null;
  }

  /** The ToolDefinitions offered now (core tools + deferred meta-tools when active). */
  get definitions(): RegisteredToolDefinition[] {
    return this.resolveOffered().definitions;
  }
}

function withSchemaKey(schema: z.ZodType<unknown>): { schemaKey?: string } {
  const schemaKey = toolSchemaKey(schema);
  return schemaKey ? { schemaKey } : {};
}

function isAvailable(def: RegisteredToolDefinition): boolean {
  return def.available?.() !== false;
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

interface DispatchedToolResult {
  result?: unknown;
  isError?: boolean;
  error?: string;
}

export class ToolDispatcher {
  constructor(public registry: ToolRegistry) {}

  async dispatch(
    call: { toolCallId: string; toolName: string; args: unknown },
    ctx: ToolContext
  ): Promise<DispatchedToolResult> {
    if (call.toolName === DESCRIBE_TOOLS_NAME && this.registry.deferredDefinitions.length > 0) {
      return this.dispatchDescribeTools(call.args);
    }
    if (call.toolName === CALL_TOOL_NAME && this.registry.deferredDefinitions.length > 0) {
      return this.dispatchDeferredCall(call, ctx);
    }
    const def = this.registry.getDefinition(call.toolName);
    if (!def) return { isError: true, error: `unknown tool: ${call.toolName}` };
    return this.runDefinition(def, call.toolCallId, call.args, ctx, false);
  }

  private dispatchDescribeTools(rawArgs: unknown): DispatchedToolResult {
    const parsed = describeToolsParams.safeParse(rawArgs);
    if (!parsed.success) {
      return { isError: true, error: `parameter validation failed: ${formatZodIssues(parsed.error)}` };
    }
    const available = this.registry.deferredDefinitions;
    const availableNames = available.map((def) => def.name);
    const seen = new Set<string>();
    const sections: string[] = [];
    const unknown: string[] = [];
    for (const rawName of parsed.data.tools) {
      const name = rawName.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const deferredDef = this.registry.getDeferredDefinition(name);
      if (deferredDef) {
        sections.push(formatDeferredToolSpec(deferredDef));
        continue;
      }
      if (this.registry.getDefinition(name)) {
        sections.push(`Tool "${name}" is already available directly at top level; call "${name}" directly instead of via ${CALL_TOOL_NAME}.`);
        continue;
      }
      unknown.push(name);
    }
    if (sections.length === 0) {
      return {
        isError: true,
        error: `Unknown deferred tool(s): ${unknown.join(", ")}. Available deferred tools: ${availableNames.join(", ")}`
      };
    }
    return {
      result: {
        specs: sections.join("\n\n"),
        ...(unknown.length > 0 ? { unknown, available: availableNames } : {})
      }
    };
  }

  private async dispatchDeferredCall(
    call: { toolCallId: string; toolName: string; args: unknown },
    ctx: ToolContext
  ): Promise<DispatchedToolResult> {
    const parsedOuter = callToolParams.safeParse(call.args);
    if (!parsedOuter.success) {
      return { isError: true, error: `parameter validation failed: ${formatZodIssues(parsedOuter.error)}` };
    }
    const targetName = parsedOuter.data.tool;
    const targetDef = this.registry.getDeferredDefinition(targetName);
    if (!targetDef) {
      if (this.registry.getDefinition(targetName)) {
        return {
          isError: true,
          error: `Tool "${targetName}" is available directly at top level; call "${targetName}" directly instead of via ${CALL_TOOL_NAME}.`
        };
      }
      const availableNames = this.registry.deferredDefinitions.map((def) => def.name);
      return {
        isError: true,
        error: `Unknown deferred tool: "${targetName}". Available deferred tools: ${availableNames.join(", ")}`
      };
    }
    return this.runDefinition(targetDef, call.toolCallId, parsedOuter.data.args, ctx, true);
  }

  private async runDefinition(
    def: RegisteredToolDefinition,
    toolCallId: string,
    rawArgs: unknown,
    ctx: ToolContext,
    attachSpecOnValidationError: boolean
  ): Promise<DispatchedToolResult> {
    const parsed = def.parameters.safeParse(rawArgs);
    if (!parsed.success) {
      const issues = formatZodIssues(parsed.error);
      const error = attachSpecOnValidationError
        ? `parameter validation failed for ${def.name}: ${issues}\n\nUse this exact schema and retry:\n${formatDeferredToolSpec(def)}`
        : `parameter validation failed: ${issues}`;
      return { isError: true, error };
    }
    try {
      const result = await stallWatch.watched(`tool ${def.name}`, () => def.handler(parsed.data, ctx));
      if (ctx.spoolResults === false) {
        return { result };
      }
      return {
        result: stallWatch.run(`tool ${def.name} result file`, () => maybeSpoolToolResult({
          result,
          toolName: def.name,
          toolCallId,
          threadId: ctx.threadId,
          wakeId: ctx.wakeId,
          owner: ctx.project ? { kind: "project", projectId: ctx.project.id } : { kind: "global" },
          ...(ctx.inlineResultMaxBytes !== undefined ? { maxBytes: ctx.inlineResultMaxBytes } : {}),
          ...(ctx.inlinePreviewMaxBytes !== undefined ? { previewMaxBytes: ctx.inlinePreviewMaxBytes } : {})
        }))
      };
    } catch (err) {
      const msg = errorText(err);
      return { isError: true, error: msg };
    }
  }
}

import { isRecord } from "./guards.js";

/** Static meta-tools used for on-demand schema loading and invocation of
 *  low-frequency tools without mutating the model's prompt-cached `tools` list. */
export const DESCRIBE_TOOLS_NAME = "describe_tools";
export const CALL_TOOL_NAME = "call_tool";

export interface UnwrappedToolCall {
  toolName: string;
  args: unknown;
  /** True when the call was wrapped inside `call_tool`. */
  deferred: boolean;
}

/** Unwraps `call_tool({ tool, args })` into the target tool's name and args so
 *  review gates, side-chat guards, self-write filters, and Chat UI renderers
 *  treat deferred calls identically to direct calls. */
export function unwrapDeferredToolCall(call: { toolName: string; args: unknown }): UnwrappedToolCall {
  if (call.toolName !== CALL_TOOL_NAME || !isRecord(call.args)) {
    return { toolName: call.toolName, args: call.args, deferred: false };
  }
  const target = typeof call.args.tool === "string" ? call.args.tool.trim() : "";
  if (!target) {
    return { toolName: call.toolName, args: call.args, deferred: false };
  }
  const innerArgs = isRecord(call.args.args) ? call.args.args : {};
  return { toolName: target, args: innerArgs, deferred: true };
}

/** Returns the list of tool names requested by a `describe_tools` call. */
export function describedToolNames(call: { toolName: string; args: unknown }): string[] {
  if (call.toolName !== DESCRIBE_TOOLS_NAME || !isRecord(call.args)) return [];
  const raw = call.args.tools;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

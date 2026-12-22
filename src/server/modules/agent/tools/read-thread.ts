import { z } from "zod";
import type { ToolContext, ToolDefinition } from "../tool-registry.js";
import type { AgentStore, AgentMessage } from "../agent-store.js";
import { ManagerThreadService } from "../manager-threads.js";
import { cutKeepingWhole } from "../tool-output-spool.js";
import { isModelOnlySource } from "../../../../shared/agent-message-types.js";
import { readParams } from "./read-thread-schema.js";
import { redactForReader } from "../reader-redaction.js";

/** Read the last N visible rows of a manager thread (open or archived),
 *  redacting secrets and spooling oversized rows under the reading thread. */
export function readThreadRows(
  agentStore: AgentStore,
  threadId: string,
  limit: number | null | undefined,
  ctx: Pick<ToolContext, "threadId" | "project">
): { archivedAt?: string; messages: ReturnType<typeof visibleRow>[] } | { error: string } {
  const threads = new ManagerThreadService({ agentStore });
  const thread = threads.dto(threadId);
  if (!thread) return { error: `not a manager thread: ${threadId}` };
  const visible = agentStore.getActiveMessages(threadId).filter(isVisibleRow);
  const owner = ctx.project ? { kind: "project" as const, projectId: ctx.project.id } : { kind: "global" as const };
  const messages = visible.slice(-(limit ?? 10)).map((message) => visibleRow(message, { threadId: ctx.threadId, owner }));
  return thread.archivedAt ? { archivedAt: thread.archivedAt, messages } : { messages };
}

/** A thread as a person reads it: used by managers to read another thread
 *  given as background (the personal agent reads through `threads`). */
export function buildReadThreadTool(deps: { agentStore: AgentStore }): ToolDefinition<z.infer<typeof readParams>, unknown> {
  return {
    name: "read_thread",
    description: "Read the last N rows a person would see in a manager thread (the user's messages, the manager's replies, worker reports; worker/personal/side_chat threads are rejected). Default 10, max 50. An archived manager thread can be read too; the answer then says when it was archived.",
    parameters: readParams,
    handler: async ({ threadId, limit }, ctx) => readThreadRows(deps.agentStore, threadId, limit, ctx)
  };
}

function isVisibleRow(message: AgentMessage): boolean {
  if (isModelOnlySource(message.source)) return false;
  if (message.content.type === "text") return message.role === "user" && Boolean(message.content.text.trim());
  if (message.content.type === "assistant") return Boolean(message.content.text?.trim());
  return false;
}

/** What a reader is given of one long row: its first 4,000 characters, the
 *  whole saved under the reading thread; its secrets hidden in both, as a
 *  history search hides them (the thread read keeps them). */
const ROW_TEXT_MAX = 4000;

function visibleRow(message: AgentMessage, reader: Parameters<typeof cutKeepingWhole>[2]) {
  const written = message.content.type === "text" ? message.content.text : message.content.type === "assistant" ? message.content.text ?? "" : "";
  const raw = redactForReader(written).text;
  return {
    seq: message.seq,
    role: message.role,
    source: message.source,
    createdAt: message.createdAt,
    text: cutKeepingWhole(raw, ROW_TEXT_MAX, reader),
    ...(raw.length > ROW_TEXT_MAX ? { textTruncated: true } : {})
  };
}

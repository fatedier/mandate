import type { z } from "zod";
import type { AgentScope } from "../agent-store.js";
import type { ToolDefinition } from "../tool-registry.js";
import { AgentHistoryStore } from "../history-store.js";
import type { Database } from "bun:sqlite";
import { managerChatHistoryParams, workerChatHistoryParams } from "./chat-history-schema.js";

type ChatHistoryParams = z.infer<typeof managerChatHistoryParams> | z.infer<typeof workerChatHistoryParams>;
type ChatHistoryResult = Awaited<ReturnType<AgentHistoryStore["searchAway"]>> | ReturnType<AgentHistoryStore["read"]>;

const exactGiven = (value: string | null | undefined): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

function cleanTimeRange(
  range: ChatHistoryParams["timeRange"]
): { preset?: "last7d" | "last30d" | "last90d" | "projectLifetime" | "all"; since?: string; until?: string } | undefined {
  if (!range) return undefined;
  return {
    ...(range.preset ? { preset: range.preset } : {}),
    ...(exactGiven(range.since) ? { since: range.since! } : {}),
    ...(exactGiven(range.until) ? { until: range.until! } : {})
  };
}

export function buildChatHistoryTools(input: { db: Database; scope: AgentScope }): ToolDefinition[] {
  const history = new AgentHistoryStore(input.db);
  return [chatHistoryTool(history, input.scope)];
}

function chatHistoryTool(
  history: AgentHistoryStore,
  scope: AgentScope
): ToolDefinition<ChatHistoryParams, ChatHistoryResult> {
  const workerScope = scope === "worker";
  return {
    name: "chat_history",
    description: workerScope
      ? "Search or read this project's historical Mandate chats (`search`: active project chats + worker task records including archived workers, pass `includeArchived`/`includeOwnThread` as needed, no project/worker/thread ids; `read`: messages around a hit via `threadId` + `seq`; read full task records with `memory` `read`)."
      : "Search or read historical Mandate chats (`search`: pass exact `projectId` for one project's chats or omit for all task records + manager/personal threads, pass `includeArchived` for archived workers, only pass real exact `workerId`/`threadId`; `read`: messages around a hit via `threadId` + `seq`; read full task records with `memory` `read`).",
    parameters: (workerScope ? workerChatHistoryParams : managerChatHistoryParams) as z.ZodType<ChatHistoryParams>,
    // Search reads run in a worker thread of their own so a search over every
    // project's word matches does not hold the server's main thread.
    handler: async (args, ctx) => {
      if (args.action === "search") {
        if (typeof args.query !== "string" || args.query.trim().length < 2) {
          throw new Error("query must be at least 2 characters for action 'search'");
        }
        if (workerScope && exactGiven(args.threadId)) {
          throw new Error("threadId is not accepted for worker search");
        }
        return history.searchAway({
          callerThreadId: ctx.threadId,
          projectId: "projectId" in args ? exactGiven(args.projectId) : undefined,
          query: args.query,
          workerId: "workerId" in args ? exactGiven(args.workerId) : undefined,
          threadId: workerScope ? undefined : exactGiven(args.threadId),
          timeRange: cleanTimeRange(args.timeRange),
          includeArchived: args.includeArchived ?? undefined,
          includeOwnThread: args.includeOwnThread ?? undefined,
          limit: args.limit ?? undefined,
          snippetsPerThread: args.snippetsPerThread ?? undefined
        });
      }
      const threadId = exactGiven(args.threadId);
      if (!threadId) throw new Error("threadId is required for action 'read'");
      if (typeof args.seq !== "number") throw new Error("seq is required for action 'read'");
      return history.read({
        callerThreadId: ctx.threadId,
        threadId,
        seq: args.seq,
        limitBefore: args.limitBefore ?? undefined,
        limitAfter: args.limitAfter ?? undefined,
        includeTools: args.includeTools ?? undefined,
        maxCharsPerMessage: args.maxCharsPerMessage ?? undefined
      });
    }
  };
}

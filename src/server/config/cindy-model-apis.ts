import type { LlmApi } from "../../shared/llm-api.js";

/** In-memory per-connection map of Cindy model wire APIs discovered from
 *  `/api/model-access/models`, kept in `config/` so model resolution reads it
 *  synchronously without importing `modules/cindy`. */
const byConnection = new Map<string, Map<string, LlmApi>>();

export function fallbackCindyModelApi(modelId: string): LlmApi {
  const lower = modelId.trim().toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (bare.startsWith("claude-") || bare.startsWith("opus") || bare.startsWith("sonnet") || bare.startsWith("haiku")) {
    return "messages";
  }
  if (bare.startsWith("gpt-") || /^o[134](?:$|[-.])/.test(bare) || bare.startsWith("gemini-")) {
    return "responses";
  }
  return "chat";
}

export function cindyModelApi(connection: string, modelId: string): LlmApi {
  return byConnection.get(connection)?.get(modelId) ?? fallbackCindyModelApi(modelId);
}

export function replaceCindyModelApis(connection: string, apis: Record<string, LlmApi> | null | undefined): void {
  if (!apis) {
    byConnection.delete(connection);
    return;
  }
  const next = new Map<string, LlmApi>();
  for (const [id, api] of Object.entries(apis)) {
    if (id && (api === "messages" || api === "responses" || api === "chat" || api === "gemini")) {
      next.set(id, api);
    }
  }
  if (next.size === 0) byConnection.delete(connection);
  else byConnection.set(connection, next);
}

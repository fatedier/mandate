import type { LlmApi } from "../../shared/llm-api.js";

/**
 * Which wire API each OpenCode (`opencode-go` / `opencode`) chat model speaks,
 * as reported by `<baseURL>/v1/models` (`recommended_api` and `api` map):
 * - `chat-completions` -> `chat` (`/openai/v1`)
 * - `responses` -> `responses` (`/openai/v1`)
 * - `messages` -> `messages` (`/anthropic/v1`)
 * - `generate-content` / `interactions` -> `gemini` (`/google/v1beta`)
 *
 * Kept per connection in memory under `config/` so synchronous model resolution
 * can read it without importing `modules/opencode`; `opencode-model-apis-refresh.ts`
 * populates and persists it from disk and live catalog listings.
 */
export type OpenCodeWireApi = LlmApi;

const byConnection = new Map<string, Map<string, OpenCodeWireApi>>();

/** Maps an OpenCode catalog entry's `recommended_api` / `api` object to a
 *  Mandate wire API, or null for non-chat / unsupported API families. */
export function opencodeWireApiOfEntry(entry: Record<string, unknown>): OpenCodeWireApi | null {
  const type = typeof entry.type === "string" ? entry.type.trim().toLowerCase() : "";
  if (type && type !== "chat") return null;

  const recommended = typeof entry.recommended_api === "string" ? entry.recommended_api.trim().toLowerCase() : "";
  const apiObj = entry.api && typeof entry.api === "object" && !Array.isArray(entry.api)
    ? (entry.api as Record<string, unknown>)
    : null;

  const mapTag = (tag: string): OpenCodeWireApi | null => {
    if (tag === "chat-completions") return "chat";
    if (tag === "responses") return "responses";
    if (tag === "messages") return "messages";
    if (tag === "generate-content" || tag === "interactions") return "gemini";
    return null;
  };

  if (recommended) {
    // Interactions models on OpenCode also expose generate-content under /google/v1beta.
    if (recommended === "interactions") {
      if (!apiObj || Object.hasOwn(apiObj, "generate-content") || Object.hasOwn(apiObj, "interactions")) {
        return "gemini";
      }
      return null;
    }
    return mapTag(recommended);
  }

  if (apiObj) {
    for (const key of ["messages", "responses", "generate-content", "interactions", "chat-completions"]) {
      if (Object.hasOwn(apiObj, key)) {
        const mapped = mapTag(key);
        if (mapped) return mapped;
      }
    }
  }
  return null;
}

/** Extracts per-model wire APIs from an OpenCode `/v1/models` payload;
 *  returns null when the payload is not a model list. */
export function opencodeApisOfListing(payload: unknown): Map<string, OpenCodeWireApi> | null {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  const apis = new Map<string, OpenCodeWireApi>();
  for (const raw of data) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) continue;
    const api = opencodeWireApiOfEntry(entry);
    if (api) apis.set(id, api);
  }
  return apis;
}

/** Fallback wire API heuristic for an OpenCode model before its catalog listing
 *  has been loaded (or for a manually entered model ID). */
export function fallbackOpenCodeModelApi(modelId: string): OpenCodeWireApi {
  const lower = modelId.trim().toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (
    bare.startsWith("claude-")
    || bare.startsWith("opus")
    || bare.startsWith("sonnet")
    || bare.startsWith("haiku")
    || bare.startsWith("minimax-")
  ) {
    return "messages";
  }
  if (bare.startsWith("gemini-")) {
    return "gemini";
  }
  if (
    bare.startsWith("gpt-")
    || bare.startsWith("grok-")
    || bare.startsWith("codex-")
    || /^o[134](?:$|[-.])/.test(bare)
  ) {
    return "responses";
  }
  return "chat";
}

export function opencodeStoredModelApi(connection: string, modelId: string): OpenCodeWireApi | undefined {
  return byConnection.get(connection)?.get(modelId);
}

export function opencodeModelApi(connection: string, modelId: string): OpenCodeWireApi {
  return byConnection.get(connection)?.get(modelId) ?? fallbackOpenCodeModelApi(modelId);
}

/** Replaces a connection's discovered OpenCode wire APIs; true when any effective
 *  model API changed. */
export function replaceOpenCodeModelApis(
  connection: string,
  apis: ReadonlyMap<string, OpenCodeWireApi>
): boolean {
  const next = new Map<string, OpenCodeWireApi>();
  for (const [id, api] of apis) {
    if (id && (api === "chat" || api === "responses" || api === "messages" || api === "gemini")) {
      next.set(id, api);
    }
  }
  const current = byConnection.get(connection) ?? new Map<string, OpenCodeWireApi>();
  const changed = current.size !== next.size || [...next].some(([id, api]) => current.get(id) !== api);
  if (next.size === 0) byConnection.delete(connection);
  else byConnection.set(connection, next);
  return changed;
}

export function opencodeModelApisSnapshot(): Record<string, Record<string, OpenCodeWireApi>> {
  return Object.fromEntries(
    [...byConnection].map(([connection, apis]) => [connection, Object.fromEntries(apis)])
  );
}

/** Restores a saved snapshot (connections it does not name are left alone);
 *  returns true when anything changed. */
export function restoreOpenCodeModelApis(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
  let changed = false;
  for (const [connection, models] of Object.entries(snapshot as Record<string, unknown>)) {
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    const apis = new Map<string, OpenCodeWireApi>();
    for (const [id, api] of Object.entries(models as Record<string, unknown>)) {
      if (api === "chat" || api === "responses" || api === "messages" || api === "gemini") {
        apis.set(id, api);
      }
    }
    if (replaceOpenCodeModelApis(connection, apis)) changed = true;
  }
  return changed;
}

/** Forgets every tag (tests). */
export function clearOpenCodeModelApis(): void {
  byConnection.clear();
}

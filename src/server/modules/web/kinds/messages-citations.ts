import { mapEventStreamData } from "../../llm/event-stream.js";

/**
 * Normalizes Messages web-search SSE quirks that some gateways emit and
 * `@ai-sdk/anthropic` rejects:
 * 1. `citations_delta` (`web_search_result_location`) missing `cited_text`,
 *    `encrypted_index`, or `title` (which may be null, not missing). Model
 *    search reads a citation's page and cited text and sends nothing back, so
 *    missing text/index default to empty and missing title defaults to null.
 * 2. `content_block_start` (`web_search_tool_result`) whose `content` wraps
 *    `web_search_tool_result_error` inside an array instead of sending the
 *    error object directly. Unwrapping the error object lets the SDK parse it
 *    so `model-search` can either recover from another search in the same
 *    stream or surface the provider's error code as a `SearchFailure`.
 */
export function withCompleteCitations(base?: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    // The global fetch as it is at each call (a test or a wrapper may replace it).
    mapEventStreamData(await (base ?? globalThis.fetch)(input, init), normalizeSearchEventData)) as typeof fetch;
}

function normalizeSearchEventData(data: string): string {
  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    return data;
  }
  const top = record(event);
  if (!top) return data;

  const contentBlock = record(top.content_block);
  if (
    top.type === "content_block_start"
    && contentBlock?.type === "web_search_tool_result"
    && Array.isArray(contentBlock.content)
    && contentBlock.content.length > 0
  ) {
    const items = contentBlock.content.map(record);
    if (items.every((item) => item?.type === "web_search_tool_result_error")) {
      const firstError = items[0]!;
      const normalizedError = typeof firstError.error_code === "string"
        ? firstError
        : { ...firstError, error_code: "unknown" };
      return JSON.stringify({
        ...top,
        content_block: { ...contentBlock, content: normalizedError }
      });
    }
    return data;
  }

  const delta = record(top.delta);
  const citation = record(delta?.citation);
  if (delta?.type !== "citations_delta" || citation?.type !== "web_search_result_location") return data;
  const titled = typeof citation.title === "string" || citation.title === null;
  if (typeof citation.cited_text === "string" && typeof citation.encrypted_index === "string" && titled) return data;
  return JSON.stringify({
    ...top,
    delta: { ...delta, citation: { ...citation, cited_text: citation.cited_text ?? "", encrypted_index: citation.encrypted_index ?? "", title: citation.title ?? null } }
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

import * as fs from "node:fs";
import { z } from "zod";
import { TOOL_CALL_STOPPED, type ToolDefinition } from "../agent/tool-registry.js";
import {
  MCP_INLINE_TOOL_RESULT_MAX_BYTES,
  sliceEndByCharAndByteLimit,
  writeSpoolFile
} from "../agent/tool-output-spool.js";
import { globalHttpClient, type HttpClient } from "../../platform/http/http-client.js";
import { formatFetchText, removeMarkerLookAlikes } from "../../../shared/web-tool-text.js";
import { fetchPage } from "./page-fetch.js";
import { convertPageAway } from "./page-convert-away.js";
import type { KeptPage, PageCopies } from "./page-copies.js";
import { params } from "./web-fetch-tool-schema.js";

/** Maximum character window returned inline (for short pages and explicit
 *  `offset > 0` reads). Combined with `WEB_FETCH_INLINE_MAX_BYTES` so inline
 *  outputs stay compact for both native models and ACP CLIs. */
export const WEB_FETCH_WINDOW = 6_000;

/** Maximum UTF-8 byte size for a complete formatted `web_fetch` tool result.
 *  Matches Mandate's MCP inline cap so large/CJK pages never trip external
 *  ACP CLI truncation thresholds. */
export const WEB_FETCH_INLINE_MAX_BYTES = MCP_INLINE_TOOL_RESULT_MAX_BYTES;

/** Maximum preview length included inline when a large page is spooled to a
 *  local file on `offset === 0`. */
export const WEB_FETCH_PREVIEW_CHARS = 2_500;
export const WEB_FETCH_PREVIEW_MAX_BYTES = 5_500;

/** The id of one result's markers: 16 hex characters from a secure source. */
export function newWebTextId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function buildWebFetchTool(deps: {
  http?: HttpClient;
  copies: PageCopies;
  randomId: () => string;
  timeoutMs?: number;
}): ToolDefinition<z.infer<typeof params>, string> {
  const http = deps.http ?? globalHttpClient;
  return {
    name: "web_fetch",
    description:
      "Read a web page (http or https). Returns its main text as Markdown: short pages inline, longer pages saved to a local file with a preview and the file path (inspect with read/bash, or pass offset to read on).",
    parameters: params,
    handler: async ({ url, offset: rawOffset }, ctx) => {
      const offset = rawOffset ?? 0;
      if (ctx.signal?.aborted) throw new Error(TOOL_CALL_STOPPED);
      // Reading on comes from the copy read first; the start of a page is
      // always read afresh.
      let page = offset > 0 ? deps.copies.get(url) : null;
      if (!page) {
        page = await read(url, http, ctx.signal, deps.timeoutMs);
        if (ctx.signal?.aborted) throw new Error(TOOL_CALL_STOPPED);
        deps.copies.set(url, page);
      }
      const length = page.text.length;
      if (offset > 0 && offset >= length) {
        throw new Error(`Offset ${offset} is past the end of the text (${length.toLocaleString("en-US")} characters).`);
      }
      const kept = page;
      const id = deps.randomId();
      const format = (windowEnd: number, savedPath?: string) =>
        formatFetchText(
          {
            finalUrl: kept.finalUrl,
            length,
            start: offset,
            end: windowEnd,
            cut: kept.cut,
            ...(savedPath ? { savedPath } : {}),
            ...(kept.title ? { title: kept.title } : {}),
            ...(kept.author ? { author: kept.author } : {}),
            ...(kept.published ? { published: kept.published } : {}),
            ...(kept.site ? { site: kept.site } : {}),
            window: kept.text.slice(offset, windowEnd)
          },
          id
        );

      if (offset === 0) {
        // Build the full sanitized, marker-wrapped representation once so both
        // inline returns and spooled files preserve identical untrusted-web
        // framing and marker-look-alike stripping across metadata and body.
        const whole = format(length);
        if (length <= WEB_FETCH_WINDOW && Buffer.byteLength(whole, "utf8") <= WEB_FETCH_INLINE_MAX_BYTES) {
          return whole;
        }
        let savedPath: string | undefined;
        if (ctx.threadId) {
          try {
            savedPath = writeSpoolFile({
              content: whole,
              threadId: ctx.threadId,
              owner: ctx.project ? { kind: "project", projectId: ctx.project.id } : { kind: "global" },
              prefix: "web-fetch"
            });
          } catch {
            // Spool failure degrades gracefully to offset-based paging.
          }
        }
        const overhead = Buffer.byteLength(format(0, savedPath), "utf8") + 32;
        const previewByteBudget = Math.max(
          512,
          Math.min(WEB_FETCH_PREVIEW_MAX_BYTES, WEB_FETCH_INLINE_MAX_BYTES - overhead)
        );
        const previewEnd = sliceEndByCharAndByteLimit(kept.text, 0, WEB_FETCH_PREVIEW_CHARS, previewByteBudget);
        if (previewEnd >= length) {
          if (savedPath) {
            try {
              fs.unlinkSync(savedPath);
            } catch {
              // Ignore cleanup failure for an unused spool file.
            }
          }
          return whole;
        }
        return format(previewEnd, savedPath);
      }

      const overhead = Buffer.byteLength(format(offset), "utf8") + 64;
      const windowByteBudget = Math.max(512, WEB_FETCH_INLINE_MAX_BYTES - overhead);
      const end = sliceEndByCharAndByteLimit(kept.text, offset, WEB_FETCH_WINDOW, windowByteBudget);
      return format(end);
    }
  };
}

async function read(url: string, http: HttpClient, signal: AbortSignal | undefined, timeoutMs: number | undefined): Promise<KeptPage> {
  try {
    const fetched = await fetchPage(url, { http, ...(signal ? { signal } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
    const converted = await convertPageAway(fetched, signal);
    // Cleaned before it is cut into windows: a look-alike marker grows when
    // replaced, and the offsets count the text as the agent is shown it.
    return { finalUrl: fetched.finalUrl, cut: fetched.cut, ...converted, text: removeMarkerLookAlikes(converted.text) };
  } catch (error) {
    if (signal?.aborted) throw new Error(TOOL_CALL_STOPPED);
    throw error;
  }
}

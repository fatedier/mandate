import * as readline from "node:readline";
import { parseArgs } from "node:util";
import { createParser } from "eventsource-parser";
import { errorText } from "../../../shared/error-text.js";

/**
 * Minimal stdio <-> Streamable HTTP MCP bridge invoked as:
 *   mandate mcp-bridge --url http://127.0.0.1:<port>/mcp
 * with the bearer token in MANDATE_MCP_TOKEN.
 *
 * Every stdout line is strictly a JSON-RPC message; diagnostics go to stderr.
 */
export async function runMcpBridgeCli(argv: string[]): Promise<number> {
  let url = "";
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        url: { type: "string" }
      },
      strict: true,
      allowPositionals: false
    });
    url = parsed.values.url?.trim() ?? "";
  } catch (err) {
    process.stderr.write(`mandate mcp-bridge: ${errorText(err)}\n`);
    return 1;
  }

  if (!url) {
    process.stderr.write("mandate mcp-bridge: --url is required\n");
    return 1;
  }

  const token = process.env.MANDATE_MCP_TOKEN?.trim() ?? "";
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  const writeStdout = (line: string) => {
    process.stdout.write(`${line}\n`);
  };

  const handleLine = async (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    let parsed: { id?: string | number | null; method?: string } | null = null;
    try {
      parsed = JSON.parse(line) as { id?: string | number | null; method?: string };
    } catch {
      writeStdout(JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" }
      }));
      return;
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    };
    if (token) headers.authorization = `Bearer ${token}`;

    try {
      // Bypass host/ACP HTTP_PROXY env vars: mcp-bridge only talks to Mandate's local loopback MCP server.
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: line,
        proxy: false
      } as RequestInit);
      if (response.status === 202 || response.status === 204) {
        return;
      }
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const bodyText = await response.text();
      if (!response.ok) {
        if (parsed?.id !== undefined) {
          writeStdout(JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            error: { code: -32603, message: `MCP HTTP ${response.status}: ${bodyText.slice(0, 300)}` }
          }));
        }
        return;
      }
      if (contentType.includes("text/event-stream")) {
        const parser = createParser({
          onEvent(event) {
            const data = event.data.trim();
            if (data) writeStdout(data);
          }
        });
        parser.feed(bodyText);
        return;
      }
      const trimmed = bodyText.trim();
      if (trimmed) {
        writeStdout(trimmed);
      }
    } catch (err) {
      if (parsed?.id !== undefined) {
        writeStdout(JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          error: { code: -32603, message: `MCP bridge error: ${errorText(err)}` }
        }));
      }
    }
  };

  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      const task = handleLine(line).finally(() => inFlight.delete(task));
      inFlight.add(task);
    });
    rl.on("close", () => resolve());
  });

  if (inFlight.size > 0) {
    await Promise.allSettled(inFlight);
  }
  return 0;
}

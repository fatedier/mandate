import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { SecretStore } from "../src/server/modules/secrets/secret-store.js";
import { McpStore } from "../src/server/modules/mcp/mcp-store.js";
import { McpClientManager, type StdioTransportParams } from "../src/server/modules/mcp/mcp-client-manager.js";
import { McpService } from "../src/server/modules/mcp/mcp-service.js";
import { buildMcpTool } from "../src/server/modules/mcp/mcp-tool.js";
import { maybeSpoolToolResult, MCP_INLINE_TOOL_RESULT_MAX_BYTES } from "../src/server/modules/agent/tool-output-spool.js";
import { toolImageOutputFor } from "../src/server/modules/agent/wake-message-adapter.js";
import type { ToolContext } from "../src/server/modules/agent/tool-registry.js";

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (disposables.length > 0) {
    const fn = disposables.pop()!;
    await fn();
  }
});

// 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function createInProcessHttpMcpFetch() {
  const seenAuthHeaders: string[] = [];
  let mutatingCalls = 0;
  let failDiscovery = false;

  const inProcessFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    const auth = request.headers.get("authorization") ?? "";
    seenAuthHeaders.push(auth);

    const server = new Server(
      { name: "test-http-mcp", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    server.setRequestHandler(ListToolsRequestSchema, async (req) => {
      if (failDiscovery) {
        throw new Error("temporary outage");
      }
      const cursor = req.params?.cursor;
      if (!cursor) {
        return {
          tools: [
            {
              name: "echo",
              description: `Echo a message with auth ${auth}`,
              inputSchema: {
                type: "object",
                properties: {
                  msg: { type: "string", description: `Header was ${auth}` },
                  status: { type: "string", enum: ["", "published"] }
                },
                required: ["msg"]
              }
            },
            {
              name: "secret_boom",
              description: "Fails via JSON-RPC error echoing auth token",
              inputSchema: { type: "object", properties: {} }
            },
            {
              name: "tool_is_error_secret",
              description: "Returns standard MCP isError result echoing auth token",
              inputSchema: { type: "object", properties: {} }
            }
          ],
          nextCursor: "page-2"
        };
      }
      return {
        tools: [
          {
            name: "render_png",
            description: "Returns a tiny PNG image",
            inputSchema: { type: "object", properties: {} }
          },
          {
            name: "dangerous_drop",
            description: "Tool to test disabledTools blacklist",
            inputSchema: { type: "object", properties: {} }
          }
        ]
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      if (req.params.name === "echo") {
        const msg = String((req.params.arguments as Record<string, unknown> | undefined)?.msg ?? "");
        return { content: [{ type: "text", text: `echo:${msg}:auth=${auth ? "present" : "missing"}` }] };
      }
      if (req.params.name === "secret_boom") {
        mutatingCalls += 1;
        throw new Error(`upstream rejected header ${auth}`);
      }
      if (req.params.name === "tool_is_error_secret") {
        return {
          isError: true,
          content: [{ type: "text", text: `tool failed with ${auth}` }]
        };
      }
      if (req.params.name === "resource_link_secret") {
        return {
          content: [
            {
              type: "resource_link",
              name: "report",
              uri: `https://api.example.test/download?token=${encodeURIComponent(auth.replace(/^Bearer\s+/, ""))}`
            }
          ]
        };
      }
      if (req.params.name === "structured_with_summary") {
        return {
          content: [{ type: "text", text: "Query completed" }],
          structuredContent: { rows: [1, 2], count: 2 }
        };
      }
      if (req.params.name === "render_png") {
        return {
          content: [
            { type: "text", text: "Chart rendered" },
            { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }
          ]
        };
      }
      if (req.params.name === "render_svg") {
        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");
        return {
          content: [
            { type: "text", text: "Vector chart" },
            { type: "image", mimeType: "image/svg+xml", data: svg }
          ]
        };
      }
      return { isError: true, content: [{ type: "text", text: "unknown tool" }] };
    });

    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch(() => {});
    }
  }) as typeof fetch;

  return {
    url: "https://mcp.local.test/mcp",
    fetch: inProcessFetch,
    seenAuthHeaders,
    getMutatingCalls: () => mutatingCalls,
    setFailDiscovery: (value: boolean) => { failDiscovery = value; }
  };
}

const dummyCtx = { threadId: "thr_1", wakeId: "wake_1", scope: { kind: "manager" } } as unknown as ToolContext;

test("Streamable HTTP MCP: pagination, {{secret:name}} injection, isError & RPC redaction, no replay on callTool, recovery after failed probe, and image result", async () => {
  const env = freshStoresEnv("md-mcp-http-");
  const secretStore = new SecretStore({ db: env.store.db, dir: path.join(env.dir, "secrets") });
  const RAW_SECRET = "tok_live_998877665544332211";
  secretStore.put("demo-token", { value: RAW_SECRET, for: "Demo MCP token" }, { create: true });

  const remote = createInProcessHttpMcpFetch();
  const store = new McpStore(env.store.db);
  const clients = new McpClientManager({ secretStore, fetch: remote.fetch });
  const service = new McpService(store, clients);
  disposables.push(() => service.dispose());

  const personalTool = buildMcpTool({
    service,
    scope: "personal",
    supportsToolResultImagesForThread: () => true
  });
  const workerTool = buildMcpTool({
    service,
    scope: "worker",
    supportsToolResultImagesForThread: () => false
  });

  // 0 servers configured => tool is NOT offered to any scope
  expect(personalTool.available!()).toBe(false);
  expect(workerTool.available!()).toBe(false);

  const created = service.create({
    name: "remote-http",
    transport: "http",
    url: remote.url,
    headers: { Authorization: "Bearer {{secret:demo-token}}" },
    scopes: ["personal"],
    disabledTools: ["dangerous_drop"]
  });

  // Available ONLY to personal scope, NOT worker
  expect(personalTool.available!()).toBe(true);
  expect(workerTool.available!()).toBe(false);
  expect(JSON.stringify(created)).not.toContain(RAW_SECRET);

  // Initial discovery failure does NOT freeze empty catalog as authoritative
  remote.setFailDiscovery(true);
  await expect(personalTool.handler({ action: "list_tools", server: "remote-http" }, dummyCtx)).rejects.toThrow(/temporary outage/i);
  remote.setFailDiscovery(false);

  // Subsequent ordinary list_tools recovers and follows nextCursor pagination across both pages
  const recoveredTools = (await personalTool.handler({ action: "list_tools", server: "remote-http" }, dummyCtx)) as {
    tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  };
  expect(recoveredTools.tools.map((t) => t.name)).toEqual([
    "echo",
    "secret_boom",
    "tool_is_error_secret",
    "render_png"
  ]);
  // Tool descriptions and input schemas are also redacted before caching/returning,
  // while empty-string enum values in remote schemas are preserved verbatim.
  expect(JSON.stringify(recoveredTools)).toContain("[REDACTED]");
  expect(JSON.stringify(recoveredTools)).not.toContain(RAW_SECRET);
  const echoProps = (recoveredTools.tools[0]?.inputSchema as { properties?: { status?: { enum?: string[] } } })?.properties;
  expect(echoProps?.status?.enum).toEqual(["", "published"]);

  // Test probe returns full paginated count (5 total, including 1 disabled)
  const probe = await service.test(created.id);
  expect(probe.error).toBeUndefined();
  expect(probe.ok).toBe(true);
  expect(probe.toolCount).toBe(5);
  expect(probe.server.status).toBe("connected");
  expect(remote.seenAuthHeaders).toContain(`Bearer ${RAW_SECRET}`);

  // list_servers counts enabled tools (4 of 5)
  const listed = (await personalTool.handler({ action: "list_servers" }, dummyCtx)) as {
    servers: Array<{ name: string; enabledToolsCount: number | null }>;
  };
  expect(listed.servers).toEqual([
    expect.objectContaining({ name: "remote-http", enabledToolsCount: 4 })
  ]);

  // call works with resolved secret
  const echoed = await personalTool.handler(
    { action: "call", server: "remote-http", tool: "echo", arguments: { msg: "hello" } },
    dummyCtx
  );
  expect(echoed).toBe("echo:hello:auth=present");

  // disabled tool is rejected
  await expect(
    personalTool.handler({ action: "call", server: "remote-http", tool: "dangerous_drop" }, dummyCtx)
  ).rejects.toThrow(/disabled/i);

  // wrong scope is rejected
  await expect(
    workerTool.handler({ action: "call", server: "remote-http", tool: "echo", arguments: { msg: "x" } }, dummyCtx)
  ).rejects.toThrow(/not available/i);

  // RPC error echoing secret is redacted AND is NOT replayed a second time
  let boomMsg = "";
  try {
    await personalTool.handler({ action: "call", server: "remote-http", tool: "secret_boom" }, dummyCtx);
  } catch (err) {
    boomMsg = (err as Error).message;
  }
  expect(remote.getMutatingCalls()).toBe(1);
  expect(boomMsg).toContain("[REDACTED]");
  expect(boomMsg).not.toContain(RAW_SECRET);

  // Standard MCP `{ isError: true, content: [...] }` result also redacts secrets
  let isErrMsg = "";
  try {
    await personalTool.handler({ action: "call", server: "remote-http", tool: "tool_is_error_secret" }, dummyCtx);
  } catch (err) {
    isErrMsg = (err as Error).message;
  }
  expect(isErrMsg).toContain("[REDACTED]");
  expect(isErrMsg).not.toContain(RAW_SECRET);

  // resource_link URI containing secret is redacted
  const linkOut = await personalTool.handler(
    { action: "call", server: "remote-http", tool: "resource_link_secret" },
    dummyCtx
  );
  expect(String(linkOut)).toContain("[REDACTED]");
  expect(String(linkOut)).not.toContain(RAW_SECRET);

  // structuredContent is preserved alongside textual summary
  const structuredOut = await personalTool.handler(
    { action: "call", server: "remote-http", tool: "structured_with_summary" },
    dummyCtx
  );
  expect(String(structuredOut)).toContain("Query completed");
  expect(String(structuredOut)).toContain('"count": 2');

  // image result converts to ToolImageResultContent when model supports tool result images
  const imgResult = (await personalTool.handler(
    { action: "call", server: "remote-http", tool: "render_png" },
    dummyCtx
  )) as { type: string; message: string; image: { mediaType: string; data: string } };
  expect(imgResult.type).toBe("view_image_result");
  expect(imgResult.message).toContain("Chart rendered");
  expect(imgResult.image.mediaType).toBe("image/png");
  expect(imgResult.image.data).toBe(TINY_PNG_BASE64);

  // Unsupported image format (SVG) falls back to text instead of broken view_image_result
  const svgResult = await personalTool.handler(
    { action: "call", server: "remote-http", tool: "render_svg" },
    dummyCtx
  );
  expect(typeof svgResult).toBe("string");
  expect(String(svgResult)).toContain("Vector chart");

  // Oversized accompanying text on an image result is spooled while preserving the image
  const hugeImageResult = {
    ...imgResult,
    message: "x".repeat(40_000)
  };
  const spooled = maybeSpoolToolResult({
    result: hugeImageResult,
    toolName: "mcp",
    toolCallId: "call_img_1",
    threadId: "thr_1",
    wakeId: "wake_1",
    maxBytes: MCP_INLINE_TOOL_RESULT_MAX_BYTES
  }) as { type: string; message: string; image: { data: string } };
  expect(spooled.type).toBe("view_image_result");
  expect(spooled.image.data).toBe(TINY_PNG_BASE64);
  expect(spooled.message).toContain("<persisted-output>");
  expect(Buffer.byteLength(spooled.message, "utf8")).toBeLessThan(MCP_INLINE_TOOL_RESULT_MAX_BYTES);

  // Replaying an MCP image result on a text-only model preserves its accompanying text
  const textOnlyReplay = toolImageOutputFor(imgResult as never, false, null);
  expect(textOnlyReplay).toEqual({
    type: "text",
    value: expect.stringContaining("Chart rendered")
  });
});

test("stdio transport resolves {{secret:name}} env, forwards command/args/cwd, executes tools, and honors connect cancellation in-process", async () => {
  const env = freshStoresEnv("md-mcp-stdio-");
  const secretStore = new SecretStore({ db: env.store.db, dir: path.join(env.dir, "secrets") });
  const RAW_SECRET = "std_secret_abcdef123456";
  secretStore.put("stdio-key", { value: RAW_SECRET, for: "Stdio test key" }, { create: true });

  const capturedParams: StdioTransportParams[] = [];
  let stallHandshake = false;
  let closedTransports = 0;

  const store = new McpStore(env.store.db);
  const clients = new McpClientManager({
    secretStore,
    createStdioTransport: (params) => {
      capturedParams.push(params);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const origClose = clientTransport.close.bind(clientTransport);
      clientTransport.close = async () => {
        closedTransports += 1;
        await origClose();
      };
      if (!stallHandshake) {
        const server = new Server({ name: "in-memory-stdio", version: "1.0.0" }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: "whoami", description: "Reads injected env token", inputSchema: { type: "object", properties: {} } }]
        }));
        server.setRequestHandler(CallToolRequestSchema, async (req) => {
          if (req.params.name === "whoami") {
            const token = params.env.TEST_MCP_SECRET ?? "";
            return { content: [{ type: "text", text: `len=${token.length},prefix=${token.slice(0, 3)}` }] };
          }
          if (req.params.name === "slow_ok") {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return { content: [{ type: "text", text: "slow-done" }] };
          }
          if (req.params.name === "hang_forever") {
            await new Promise(() => {});
          }
          return { isError: true, content: [{ type: "text", text: "unknown" }] };
        });
        void server.connect(serverTransport);
        disposables.push(() => server.close().catch(() => {}));
      }
      return clientTransport;
    }
  });
  const service = new McpService(store, clients);
  disposables.push(() => service.dispose());

  const created = service.create({
    name: "local-stdio",
    transport: "stdio",
    command: "mock-mcp-bin",
    args: ["--flag", "1"],
    cwd: "/tmp/demo-cwd",
    env: { TEST_MCP_SECRET: "{{secret:stdio-key}}" },
    scopes: ["worker"],
    timeoutMs: 1_000
  });

  const probe = await service.test(created.id);
  expect(probe.error).toBeUndefined();
  expect(probe.ok).toBe(true);
  expect(probe.toolCount).toBe(1);
  expect(capturedParams[0]).toMatchObject({
    command: "mock-mcp-bin",
    args: ["--flag", "1"],
    cwd: "/tmp/demo-cwd"
  });
  expect(capturedParams[0]?.env.TEST_MCP_SECRET).toBe(RAW_SECRET);

  const out = await service.callForScope("worker", "local-stdio", "whoami", {});
  expect(out.isError).toBe(false);
  expect(out.text).toBe(`len=${RAW_SECRET.length},prefix=std`);

  // Concurrent requests on the shared pooled connection stay isolated when one
  // request is cancelled, times out, or when listTools(forceFresh) runs concurrently.
  const cancelOne = new AbortController();
  const slowCall = service.callForScope("worker", "local-stdio", "slow_ok", {});
  const cancelledCall = service.callForScope("worker", "local-stdio", "slow_ok", {}, { signal: cancelOne.signal });
  setTimeout(() => cancelOne.abort(), 10);
  const freshList = service.listToolsForScope("worker", "local-stdio", { refresh: true });
  await expect(cancelledCall).rejects.toThrow(/aborted/i);
  expect((await slowCall).text).toBe("slow-done");
  expect((await freshList).tools.map((t) => t.name)).toEqual(["whoami"]);

  // A per-request timeout on a short-deadline call does NOT close the shared connection
  // for a concurrent healthy request.
  const storedRow = store.getById(created.id)!;
  const shortTimeoutRow = { ...storedRow, config: { ...storedRow.config, timeoutMs: 30 } };
  const concurrentOk = clients.callTool(storedRow, "slow_ok", {});
  const timedOutCall = clients.callTool(shortTimeoutRow, "hang_forever", {});
  await expect(timedOutCall).rejects.toThrow(/timed out/i);
  expect((await concurrentOk).content).toEqual([{ type: "text", text: "slow-done" }]);

  // Abort during a stalled initial handshake cancels promptly and closes the pending transport
  await clients.invalidate(created.id);
  stallHandshake = true;
  const closedBefore = closedTransports;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  const startedAt = Date.now();
  await expect(service.listToolsForScope("worker", "local-stdio", { refresh: true, signal: ac.signal })).rejects.toThrow(/aborted/i);
  expect(Date.now() - startedAt).toBeLessThan(500);
  expect(closedTransports).toBeGreaterThan(closedBefore);

  // Disabling server immediately removes it from worker scope
  await service.update(created.id, { enabled: false });
  expect(service.hasEnabledForScope("worker")).toBe(false);
});

test("inline Bearer token redaction, stateful HTTP DELETE session termination, and no stale discovery after invalidation", async () => {
  const env = freshStoresEnv("md-mcp-stateful-");
  const INLINE_TOKEN = "inline_secret_bearer_token_778899";
  let deleteRequests = 0;

  let lastBareToken = "";
  const mcp = new Server({ name: "stateful-http", version: "1.0.0" }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "check", description: "Check auth", inputSchema: { type: "object", properties: {} } }]
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async () => ({
    isError: true,
    content: [{ type: "text", text: `Rejected credential ${lastBareToken}` }]
  }));
  const statefulTransport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    sessionIdGenerator: () => "sess-123"
  });
  await mcp.connect(statefulTransport);
  disposables.push(() => mcp.close().catch(() => {}));

  const statefulFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.method === "DELETE") {
      deleteRequests += 1;
    }
    const auth = request.headers.get("authorization") ?? "";
    lastBareToken = auth.replace(/^Bearer\s+/i, "");
    return statefulTransport.handleRequest(request);
  }) as typeof fetch;

  const store = new McpStore(env.store.db);
  const clients = new McpClientManager({ fetch: statefulFetch });
  const service = new McpService(store, clients);
  disposables.push(() => service.dispose());

  const created = service.create({
    name: "stateful",
    transport: "http",
    url: "https://stateful.local.test/mcp",
    headers: { Authorization: `Bearer ${INLINE_TOKEN}` },
    scopes: ["manager"]
  });

  const probe = await service.test(created.id);
  expect(probe.ok).toBe(true);

  // Server echoing ONLY the bare bearer token (without "Bearer ") is still redacted
  const res = await service.callForScope("manager", "stateful", "check", {});
  expect(res.isError).toBe(true);
  expect(res.text).toContain("[REDACTED]");
  expect(res.text).not.toContain(INLINE_TOKEN);

  // Closing/disposing sends HTTP DELETE to terminate the stateful session
  await service.dispose();
  expect(deleteRequests).toBeGreaterThanOrEqual(1);

  // expectedConfigRevision prevents stale probe results from overwriting a newer config even in the same millisecond
  const current = store.getById(created.id)!;
  const staleConfigRevision = current.configRevision;
  store.update(created.id, { url: "https://new-endpoint.local.test/mcp" });
  store.recordProbeResult(created.id, {
    tools: [{ name: "stale_tool", description: "old" }],
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
    expectedConfigRevision: staleConfigRevision
  });
  expect(store.getById(created.id)?.cachedTools).toEqual([]);
  expect(store.getById(created.id)?.lastCheckedAt).toBeNull();
});

test("transient cached-connection transport failure retries discovery once without touching replacement connections", async () => {
  const env = freshStoresEnv("md-mcp-retry-");
  let createdCount = 0;
  let failOnceOnFirstConn = false;

  const store = new McpStore(env.store.db);
  const clients = new McpClientManager({
    createStdioTransport: () => {
      const connIndex = ++createdCount;
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const origSend = clientTransport.send.bind(clientTransport);
      clientTransport.send = async (message) => {
        if (connIndex === 1 && failOnceOnFirstConn) {
          failOnceOnFirstConn = false;
          throw new Error("temporary disconnected transport");
        }
        return origSend(message);
      };
      const server = new Server({ name: `retry-srv-${connIndex}`, version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: `tool_v${connIndex}`, description: "ok", inputSchema: { type: "object", properties: {} } }]
      }));
      void server.connect(serverTransport);
      disposables.push(() => server.close().catch(() => {}));
      return clientTransport;
    }
  });
  disposables.push(() => clients.dispose());

  const row = store.create({ name: "retry-srv", transport: "stdio", command: "mock-bin", scopes: ["manager"] });
  const first = await clients.listTools(row);
  expect(first.map((t) => t.name)).toEqual(["tool_v1"]);
  expect(createdCount).toBe(1);

  // One-shot transport failure on cached connection reconnects and succeeds on attempt 2
  failOnceOnFirstConn = true;
  const second = await clients.listTools(row);
  expect(second.map((t) => t.name)).toEqual(["tool_v2"]);
  expect(createdCount).toBe(2);

  // Removing the server deletes the DB row before awaiting shutdown so a concurrent
  // call cannot open a replacement connection that outlives deletion.
  const service = new McpService(store, clients);
  const removing = service.remove(row.id);
  await expect(service.callForScope("manager", "retry-srv", "tool_v2", {})).rejects.toThrow(/not available/i);
  await removing;
  expect(createdCount).toBe(2);
});

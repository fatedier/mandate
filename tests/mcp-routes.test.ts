import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { mcpModule } from "../src/server/modules/mcp/module.js";
import { McpStore } from "../src/server/modules/mcp/mcp-store.js";
import { McpOAuthManager, McpOAuthStore } from "../src/server/modules/mcp/mcp-oauth.js";
import { McpClientManager } from "../src/server/modules/mcp/mcp-client-manager.js";
import { McpService } from "../src/server/modules/mcp/mcp-service.js";
import type { AppDeps } from "../src/server/app/deps.js";

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (disposables.length > 0) {
    await disposables.pop()!();
  }
});

test("Settings MCP routes support CRUD, JSON import, SSE rejection, secret masking, and live test probe", async () => {
  const env = freshStoresEnv("md-mcp-routes-");
  const inProcessFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const server = new Server({ name: "route-probe", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }]
    }));
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch(() => {});
    }
  }) as typeof fetch;

  const service = new McpService(new McpStore(env.store.db), new McpClientManager({ fetch: inProcessFetch }));
  disposables.push(() => service.dispose());

  const app = new Hono();
  mcpModule.mountRoutes!(app, {
    deps: { mcp: service } as unknown as AppDeps,
    upgradeWebSocket: (() => {}) as never
  });

  const req = (method: string, url: string, body?: unknown) =>
    app.request(url, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {})
    });

  const endpoint = "https://mcp.routes.test/mcp";

  // Empty GET
  let res = await req("GET", "/api/settings/mcp");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ servers: [] });

  // POST single server with raw sensitive header — response must NOT leak it
  const SECRET = "Bearer sk-raw-secret-9999";
  res = await req("POST", "/api/settings/mcp", {
    name: "docs",
    transport: "http",
    url: endpoint,
    headers: { Authorization: SECRET }
  });
  expect(res.status).toBe(201);
  const createText = await res.text();
  expect(createText).not.toContain("sk-raw-secret-9999");
  const created = JSON.parse(createText) as { server: { id: string; name: string } };
  expect(created.server.name).toBe("docs");

  // POST legacy SSE importJson -> 400
  res = await req("POST", "/api/settings/mcp", {
    importJson: JSON.stringify({ mcpServers: { bad: { type: "sse", url: "https://example.com/sse" } } })
  });
  expect(res.status).toBe(400);
  expect((await res.json() as { error: string }).error).toMatch(/SSE/i);

  // POST valid importJson -> 201
  res = await req("POST", "/api/settings/mcp", {
    importJson: JSON.stringify({
      mcpServers: {
        fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
      }
    })
  });
  expect(res.status).toBe(201);
  const imported = await res.json() as { imported: Array<{ name: string }>; servers: Array<{ name: string }> };
  expect(imported.imported.map((s) => s.name)).toEqual(["fs"]);
  expect(imported.servers.map((s) => s.name)).toEqual(["docs", "fs"]);

  // POST /test probes loopback server
  res = await req("POST", `/api/settings/mcp/${created.server.id}/test`);
  expect(res.status).toBe(200);
  const tested = await res.json() as { ok: boolean; toolCount: number };
  expect(tested.ok).toBe(true);
  expect(tested.toolCount).toBe(1);

  // PATCH disables a tool
  res = await req("PATCH", `/api/settings/mcp/${created.server.id}`, { disabledTools: ["ping"] });
  expect(res.status).toBe(200);
  const patched = await res.json() as { server: { disabledTools: string[] } };
  expect(patched.server.disabledTools).toEqual(["ping"]);

  // Malformed PATCH payloads are rejected with 400 without mutating stored headers/enabled
  res = await req("PATCH", `/api/settings/mcp/${created.server.id}`, { headers: "not-an-object" });
  expect(res.status).toBe(400);
  res = await req("PATCH", `/api/settings/mcp/${created.server.id}`, { enabled: "false" });
  expect(res.status).toBe(400);
  res = await req("PATCH", `/api/settings/mcp/${created.server.id}`, { description: 12345 });
  expect(res.status).toBe(400);
  const afterBadPatch = (await (await req("GET", "/api/settings/mcp")).json()) as {
    servers: Array<{ id: string; headers: Array<{ key: string; configured: boolean }> }>;
  };
  expect(afterBadPatch.servers.find((s) => s.id === created.server.id)?.headers).toEqual([
    expect.objectContaining({ key: "Authorization", configured: true })
  ]);

  // DELETE removes it; second DELETE returns 404
  res = await req("DELETE", `/api/settings/mcp/${created.server.id}`);
  expect(res.status).toBe(200);
  res = await req("DELETE", `/api/settings/mcp/${created.server.id}`);
  expect(res.status).toBe(404);
});

test("Settings MCP OAuth routes validate payloads, mask clientSecret, support start/status/cancel/logout, and set Cache-Control: no-store", async () => {
  const env = freshStoresEnv("md-mcp-oauth-routes-");
  const mockFetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.includes("oauth-protected-resource")) {
      return Response.json({
        resource: "https://oauth.routes.test/mcp",
        authorization_servers: ["https://oauth.routes.test/auth"]
      });
    }
    if (url.pathname.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: "https://oauth.routes.test/auth",
        authorization_endpoint: "https://oauth.routes.test/auth/authorize",
        token_endpoint: "https://oauth.routes.test/auth/token",
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"]
      });
    }
    return new Response("Unauthorized", { status: 401 });
  }) as typeof fetch;

  const store = new McpStore(env.store.db);
  const oauth = new McpOAuthManager(store, new McpOAuthStore(env.store.db), {
    fetch: mockFetch,
    opener: { openUrl: async () => false }
  });
  const service = new McpService(store, new McpClientManager({ oauthManager: oauth, fetch: mockFetch }), oauth);
  disposables.push(() => service.dispose());

  const app = new Hono();
  mcpModule.mountRoutes!(app, {
    deps: { mcp: service } as unknown as AppDeps,
    upgradeWebSocket: (() => {}) as never
  });

  const req = (method: string, url: string, body?: unknown) =>
    app.request(url, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {})
    });

  // Create OAuth server with raw client secret; response must NOT leak it
  const RAW_SECRET = "raw_oauth_client_secret_9001";
  let res = await req("POST", "/api/settings/mcp", {
    name: "oauth-demo",
    transport: "http",
    url: "https://oauth.routes.test/mcp",
    auth: { type: "oauth", oauthClientId: "cid-1", clientSecret: RAW_SECRET, scopes: ["read"] }
  });
  expect(res.status).toBe(201);
  const text = await res.text();
  expect(text).not.toContain(RAW_SECRET);
  const created = JSON.parse(text) as { server: { id: string; oauth?: { status: string; clientSecretConfigured: boolean } } };
  expect(created.server.oauth?.status).toBe("unauthenticated");
  expect(created.server.oauth?.clientSecretConfigured).toBe(true);

  // Start OAuth login
  res = await req("POST", `/api/settings/mcp/${created.server.id}/oauth/start`, { openBrowser: false });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const started = (await res.json()) as { requestId: string; url: string; status: string };
  expect(started.status).toBe("pending");
  expect(started.url).toContain("https://oauth.routes.test/auth/authorize");

  // Status endpoint returns pending with no-store
  res = await req("GET", `/api/settings/mcp/oauth/status?requestId=${encodeURIComponent(started.requestId)}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect((await res.json() as { status: string }).status).toBe("pending");

  // Missing params on /oauth/complete return 400
  res = await req("POST", "/api/settings/mcp/oauth/complete", { requestId: started.requestId });
  expect(res.status).toBe(400);

  // Cancel pending session
  res = await req("POST", "/api/settings/mcp/oauth/cancel", { requestId: started.requestId });
  expect(res.status).toBe(200);
  expect((await res.json() as { cancelled: boolean }).cancelled).toBe(true);

  // Logout succeeds idempotently
  res = await req("POST", `/api/settings/mcp/${created.server.id}/oauth/logout`);
  expect(res.status).toBe(200);
  expect(((await res.json()) as { server: { oauth?: { status: string } } }).server.oauth?.status).toBe("unauthenticated");
});

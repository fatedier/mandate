import { afterAll, beforeAll, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { browserForFile } from "./helpers/browser.js";
import { look, trackPageErrors } from "./helpers/page-diagnostics.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { settle, trackRequests } from "./helpers/settle.js";
import { assertStubProvider, respond, seedStubProvider, shown, toolOutputs } from "./helpers/responses-stub.js";
import { waitFor } from "./helpers/wait.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";

/**
 * Custom MCP servers end-to-end through the compiled Mandate binary:
 * - Real loopback Streamable HTTP MCP server + real stdio child-process MCP server
 * - `{{secret:...}}` injection via Mandate Secrets (raw value never exposed to UI or model)
 * - Settings › MCP UI: JSON import (plus legacy SSE rejection), stdio form, live Test,
 *   per-tool blacklist toggle, light/dark desktop & phone layouts
 * - Real manager agent turn invoking `mcp` (`list_servers`, `list_tools`, `call` HTTP & stdio)
 *   and rendering tool summaries in chat
 */

let server: RunningServer;
const browser = browserForFile();
let modelStub: ReturnType<typeof Bun.serve>;
let mcpHttpServer: ReturnType<typeof Bun.serve>;
let mcpOAuthServer: ReturnType<typeof Bun.serve>;
let tmpDir = "";
let stdioScriptPath = "";
let threadId = "";

const RAW_SECRET = "mcp_e2e_secret_9876543210";
const OAUTH_ACCESS_TOKEN = "mcp_e2e_oauth_access_token_424242";
const OAUTH_REFRESH_TOKEN = "mcp_e2e_oauth_refresh_token_424242";
const seenHttpAuth: string[] = [];
const modelBodies: Array<Record<string, unknown>> = [];

function writeStdioServerScript(dir: string): string {
  const scriptPath = path.join(dir, "e2e-stdio-mcp.mjs");
  // Self-contained JSON-RPC 2.0 stdio MCP server using only Node/Bun built-ins
  // so it starts fast with zero module resolution assumptions from tmpDir.
  fs.writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: req.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "e2e-stdio-mcp", version: "1.0.0" }
      }
    });
  }
  if (req.method === "tools/list") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "stdio_ping",
            description: "Returns injected secret length from child env",
            inputSchema: { type: "object", properties: {} }
          }
        ]
      }
    });
  }
  if (req.method === "tools/call") {
    if (req.params?.name === "stdio_ping") {
      const tok = process.env.MCP_DEMO_TOKEN || "";
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "pong:len=" + tok.length }] }
      });
    }
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: { isError: true, content: [{ type: "text", text: "unknown tool" }] }
    });
  }
  send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
});
`,
    "utf8"
  );
  return scriptPath;
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-e2e-mcp-"));
  stdioScriptPath = writeStdioServerScript(tmpDir);

  mcpHttpServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/mcp") return new Response("not found", { status: 404 });
      const auth = request.headers.get("authorization") ?? "";
      seenHttpAuth.push(auth);
      const mcp = new Server({ name: "e2e-http-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: "echo",
            description: "Echo message with auth verification",
            inputSchema: {
              type: "object",
              properties: { msg: { type: "string" } },
              required: ["msg"]
            }
          },
          {
            name: "dangerous_drop",
            description: "Disabled via Settings UI",
            inputSchema: { type: "object", properties: {} }
          }
        ]
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
        if (req.params.name === "echo") {
          const msg = String((req.params.arguments as Record<string, unknown> | undefined)?.msg ?? "");
          return { content: [{ type: "text", text: `echo:${msg}:auth=${auth === `Bearer ${RAW_SECRET}` ? "ok" : "bad"}` }] };
        }
        return { isError: true, content: [{ type: "text", text: "unknown tool" }] };
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(transport);
      try {
        return await transport.handleRequest(request);
      } finally {
        await mcp.close().catch(() => {});
      }
    }
  });

  // Real loopback OAuth 2.1 Authorization Server + protected Streamable HTTP MCP server
  const oauthCodes = new Map<string, { challenge: string; redirectUri: string; clientId: string }>();
  const oauthClients = new Set<string>();
  mcpOAuthServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const origin = `http://127.0.0.1:${mcpOAuthServer.port}`;
      if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["mcp:read"]
        });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"]
        });
      }
      if (url.pathname === "/register" && request.method === "POST") {
        const body = (await request.json()) as { redirect_uris?: string[] };
        const clientId = `e2e_dcr_${oauthClients.size + 1}`;
        oauthClients.add(clientId);
        return Response.json(
          {
            client_id: clientId,
            redirect_uris: body.redirect_uris ?? [],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none"
          },
          { status: 201 }
        );
      }
      if (url.pathname === "/authorize" && request.method === "GET") {
        const clientId = url.searchParams.get("client_id") ?? "";
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const challenge = url.searchParams.get("code_challenge") ?? "";
        const code = `e2e_code_${crypto.randomBytes(6).toString("hex")}`;
        oauthCodes.set(code, { challenge, redirectUri, clientId });
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        target.searchParams.set("state", state);
        return Response.redirect(target.toString(), 302);
      }
      if (url.pathname === "/token" && request.method === "POST") {
        const form = new URLSearchParams(await request.text());
        const code = form.get("code") ?? "";
        const verifier = form.get("code_verifier") ?? "";
        const redirectUri = form.get("redirect_uri") ?? "";
        const clientId = form.get("client_id") ?? "";
        const saved = oauthCodes.get(code);
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (!saved || saved.redirectUri !== redirectUri || saved.clientId !== clientId || saved.challenge !== challenge) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        oauthCodes.delete(code);
        return Response.json({
          access_token: OAUTH_ACCESS_TOKEN,
          refresh_token: OAUTH_REFRESH_TOKEN,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp:read"
        });
      }
      if (url.pathname === "/mcp") {
        if (request.headers.get("authorization") !== `Bearer ${OAUTH_ACCESS_TOKEN}`) {
          return new Response("Unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }
          });
        }
        const mcp = new Server({ name: "e2e-oauth-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            {
              name: "oauth_whoami",
              description: "Protected by OAuth 2.1",
              inputSchema: { type: "object", properties: {} }
            }
          ]
        }));
        mcp.setRequestHandler(CallToolRequestSchema, async () => ({
          content: [{ type: "text", text: "oauth:authenticated" }]
        }));
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        await mcp.connect(transport);
        try {
          return await transport.handleRequest(request);
        } finally {
          await mcp.close().catch(() => {});
        }
      }
      return new Response("not found", { status: 404 });
    }
  });

  modelStub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/responses")) return new Response("not found", { status: 404 });
      const body = (await request.json()) as Record<string, unknown>;
      const text = shown(body);
      if (!text.includes("mcp-e2e-case")) {
        return respond(`other-${modelBodies.length}`, { text: "ok" });
      }
      modelBodies.push(body);
      const outputs = toolOutputs(body);
      const id = `mcp-${modelBodies.length}`;
      if (outputs.length === 0) {
        return respond(id, { call: { name: "mcp", args: { action: "list_servers" } } });
      }
      if (outputs.length === 1) {
        return respond(id, { call: { name: "mcp", args: { action: "list_tools", server: "remote-http" } } });
      }
      if (outputs.length === 2) {
        return respond(id, {
          call: { name: "mcp", args: { action: "call", server: "remote-http", tool: "echo", arguments: { msg: "from-e2e" } } }
        });
      }
      if (outputs.length === 3) {
        return respond(id, {
          call: { name: "mcp", args: { action: "call", server: "local-stdio", tool: "stdio_ping", arguments: {} } }
        });
      }
      return respond(id, { text: "Both HTTP and stdio MCP servers answered cleanly." });
    }
  });

  server = await startServer({
    configured: true,
    seed(dataDir) {
      seedStubProvider(dataDir, modelStub.port);
      const store = new MandateStore(dataDir);
      try {
        threadId = new AgentStore(store.db).createManagerThread("MCP verification").id;
      } finally {
        store.db.close();
      }
    }
  });
  await assertStubProvider(server.baseUrl, modelStub.port);

  // Store secret via real HTTP API so {{secret:mcp-demo-token}} resolves for both transports.
  const putSecret = await fetch(`${server.baseUrl}/api/secrets/mcp-demo-token`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ value: RAW_SECRET, for: "MCP E2E token", create: true })
  });
  expect(putSecret.status).toBe(200);
}, 60_000);

afterAll(() => {
  server?.cleanup();
  modelStub?.stop(true);
  mcpHttpServer?.stop(true);
  mcpOAuthServer?.stop(true);
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function newTrackedPage(opts: Parameters<typeof browser.newPage>[0]): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage(opts);
  page.setDefaultTimeout(20_000);
  const errors = trackPageErrors(page);
  return { page, errors };
}

test("Settings MCP UI imports Streamable HTTP, rejects legacy SSE, adds stdio server, tests both, toggles tool, and runs cleanly across themes", async () => {
  const { page, errors } = await newTrackedPage({ viewport: { width: 1280, height: 860 }, colorScheme: "light" });
  try {
    const requests = await trackRequests(page);
    await page.goto(`${server.baseUrl}/settings?tab=mcp`);
    await waitFor(page.locator('[data-slot="mcp-empty"]'));
    await requests.idle();
    expect(await pageOverflow(page)).toEqual([]);

    // 1. Reject deprecated legacy SSE via Import JSON
    await page.getByRole("button", { name: "Import JSON" }).click();
    await page.locator('[data-slot="mcp-import-json"]').fill(
      JSON.stringify({ mcpServers: { old: { type: "sse", url: "https://legacy.example.test/sse" } } })
    );
    await page.locator('[data-slot="mcp-import"]').getByRole("button", { name: "Import" }).click();
    await waitFor(page.locator('[data-slot="mcp-import"] [role="alert"]'));
    expect(await page.locator('[data-slot="mcp-import"] [role="alert"]').textContent()).toMatch(/SSE/i);

    // 2. Import Streamable HTTP server referencing {{secret:mcp-demo-token}}
    await page.locator('[data-slot="mcp-import-json"]').fill(
      JSON.stringify({
        mcpServers: {
          "remote-http": {
            url: `http://127.0.0.1:${mcpHttpServer.port}/mcp`,
            headers: { Authorization: "Bearer {{secret:mcp-demo-token}}" }
          }
        }
      })
    );
    await page.locator('[data-slot="mcp-import"]').getByRole("button", { name: "Import" }).click();
    await waitFor(page.locator('[data-slot="mcp-row"][data-name="remote-http"]'));

    // 3. Add real stdio child-process server via form
    await page.getByRole("button", { name: "Add server" }).click();
    const form = page.locator('[data-slot="mcp-form"]');
    await form.getByLabel("Name").fill("local-stdio");
    await form.getByLabel("Command").fill("bun");
    await form.getByRole("button", { name: "Add argument" }).click();
    await form.getByLabel("Argument 1", { exact: true }).fill("run");
    await form.getByRole("button", { name: "Add argument" }).click();
    await form.getByLabel("Argument 2", { exact: true }).fill(stdioScriptPath);
    await form.getByRole("button", { name: "Add row" }).click();
    await form.getByLabel("Environment variables key").fill("MCP_DEMO_TOKEN");
    await form.getByLabel("Environment variables value").fill("{{secret:mcp-demo-token}}");
    await form.getByRole("button", { name: "Add server" }).click();
    await waitFor(page.locator('[data-slot="mcp-row"][data-name="local-stdio"]'));

    // 4. Test both servers live
    await page.getByRole("button", { name: "Test local-stdio" }).click();
    await waitFor(page.locator('[data-slot="mcp-row"][data-name="local-stdio"]').getByText("1 / 1 tool"));

    await page.getByRole("button", { name: "Test remote-http" }).click();
    await waitFor(page.locator('[data-slot="mcp-row"][data-name="remote-http"]').getByText("2 / 2 tools"));
    await waitFor(page.locator('[data-slot="mcp-tools-list"]'));

    // 5. Disable `dangerous_drop` via per-tool Switch
    await page.getByRole("switch", { name: "Toggle tool dangerous_drop" }).click();
    await waitFor(page.locator('[data-slot="mcp-row"][data-name="remote-http"]').getByText("1 / 2 tools"));
    await requests.idle();
    await settle(page);

    // Raw secret never appears anywhere in DOM
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(RAW_SECRET);
    expect(await pageOverflow(page)).toEqual([]);

    // Capture light and dark desktop views for visual review
    await look(page, "mcp-settings-light");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
    await settle(page);
    await look(page, "mcp-settings-dark");

    // Note: the SSE 400 validation request above was intentional; verify zero uncaught page errors
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }

  // Phone layout check
  const phone = await newTrackedPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
  try {
    await phone.page.goto(`${server.baseUrl}/settings?tab=mcp`);
    await waitFor(phone.page.locator('[data-slot="mcp-row"][data-name="remote-http"]'));
    await settle(phone.page);
    expect(await pageOverflow(phone.page)).toEqual([]);
    await look(phone.page, "mcp-settings-phone");
    expect(phone.errors).toEqual([]);
  } finally {
    await phone.page.close();
  }
}, 60_000);

test("manager agent discovers and invokes both HTTP and stdio MCP tools with secrets redacted and chat summary rendered", async () => {
  const sent = await fetch(`${server.baseUrl}/api/agents/threads/${threadId}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "mcp-e2e-case: verify both MCP servers" })
  });
  expect(sent.status).toBe(202);

  const { page, errors } = await newTrackedPage({ viewport: { width: 1280, height: 860 }, colorScheme: "dark" });
  try {
    await page.goto(`${server.baseUrl}/threads/${threadId}`);
    await waitFor(page.getByText("Both HTTP and stdio MCP servers answered cleanly."), { timeout: 30_000 });
    await settle(page);

    // Verify model received the unified `mcp` tool and exact outputs without raw secret
    const lastBody = modelBodies.at(-1)!;
    const toolNames = ((lastBody.tools as Array<{ name?: string }> | undefined) ?? []).map((t) => t.name);
    expect(toolNames).toContain("mcp");
    const outputs = toolOutputs(lastBody);
    expect(outputs[0]).toContain("remote-http");
    expect(outputs[0]).toContain("local-stdio");
    expect(outputs[1]).toContain("echo");
    expect(outputs[1]).not.toContain("dangerous_drop");
    expect(outputs[2]).toContain("echo:from-e2e:auth=ok");
    expect(outputs[3]).toContain(`pong:len=${RAW_SECRET.length}`);
    expect(seenHttpAuth).toContain(`Bearer ${RAW_SECRET}`);
    expect(modelBodies.some((b) => JSON.stringify(b).includes(RAW_SECRET))).toBe(false);

    // Chat shows the MCP tool-run tally cleanly
    expect(await page.evaluate(() => document.body.innerText)).toContain("Called 4 MCP tools");
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(RAW_SECRET);
    await look(page, "mcp-chat-desktop");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 60_000);

test("Settings MCP OAuth 2.1 completes browser DCR + PKCE loopback authorization, discovers tools, and signs out cleanly", async () => {
  const { page, errors } = await newTrackedPage({ viewport: { width: 1280, height: 860 }, colorScheme: "dark" });
  try {
    const requests = await trackRequests(page);
    await page.goto(`${server.baseUrl}/settings?tab=mcp`);
    await waitFor(page.locator('[data-slot="mcp-row"][data-name="remote-http"]'));
    await requests.idle();

    // Add an HTTP MCP server configured for OAuth 2.1 (Dynamic Client Registration)
    await page.getByRole("button", { name: "Add server" }).click();
    const form = page.locator('[data-slot="mcp-form"]');
    await form.locator('[data-slot="mcp-transport-http"]').click();
    await form.locator('[data-slot="mcp-auth-oauth"]').click();
    await form.getByLabel("Name").fill("oauth-remote");
    await form.getByLabel("Endpoint URL").fill(`http://127.0.0.1:${mcpOAuthServer.port}/mcp`);
    await form.getByRole("button", { name: "Add server" }).click();

    const oauthRow = page.locator('[data-slot="mcp-row"][data-name="oauth-remote"]');
    await waitFor(oauthRow);
    expect(await oauthRow.locator('[data-slot="mcp-oauth-badge"]').textContent()).toBe("OAuth · Sign in required");

    // Capture the start response URL and click Sign in
    const startResponsePromise = page.waitForResponse(
      (res) => res.url().includes("/oauth/start") && res.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Sign in oauth-remote" }).click();
    const startRes = await startResponsePromise;
    expect(startRes.status()).toBe(200);
    const startPayload = (await startRes.json()) as { url: string; requestId: string };
    await waitFor(oauthRow.locator('[data-slot="mcp-oauth-panel"]'));

    // Simulate the user approving in their browser -> follows 302 redirect to Mandate's loopback callback
    const authRes = await fetch(startPayload.url, { redirect: "follow" });
    expect(authRes.status).toBe(200);
    expect(await authRes.text()).toContain("Authorization Complete");

    // Settings UI polls status, closes the inline panel, shows Signed in + discovered tool count
    await waitFor(oauthRow.getByText("OAuth · Signed in"), { timeout: 15_000 });
    await waitFor(oauthRow.getByText("1 / 1 tool"), { timeout: 15_000 });
    await settle(page);

    // Tokens never appear anywhere in DOM and layout has zero horizontal overflow
    const bodyText = await page.evaluate(() => document.body.innerText);
    expect(bodyText).not.toContain(OAUTH_ACCESS_TOKEN);
    expect(bodyText).not.toContain(OAUTH_REFRESH_TOKEN);
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, "mcp-settings-oauth-dark");

    // Sign out confirms and reverts badge cleanly
    await page.getByRole("button", { name: "Sign out oauth-remote" }).click();
    await waitFor(page.getByRole("button", { name: "Sign out", exact: true }));
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await waitFor(oauthRow.getByText("OAuth · Sign in required"), { timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 60_000);

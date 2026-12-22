import { afterEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { McpStore } from "../src/server/modules/mcp/mcp-store.js";
import { McpOAuthManager, McpOAuthStore } from "../src/server/modules/mcp/mcp-oauth.js";
import { McpClientManager } from "../src/server/modules/mcp/mcp-client-manager.js";
import { McpService } from "../src/server/modules/mcp/mcp-service.js";

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (disposables.length > 0) {
    await disposables.pop()!();
  }
});

interface MockOAuthServerOptions {
  origin?: string;
  requirePreRegisteredClient?: { clientId: string; clientSecret?: string };
  failRefreshWith?: "invalid_grant" | "server_error" | null;
}

/**
 * In-process RFC 9728 + RFC 8414 + RFC 7591 + OAuth 2.1 PKCE + Streamable HTTP MCP server.
 */
function createInProcessOAuthMcp(opts: MockOAuthServerOptions = {}) {
  const origin = opts.origin ?? "https://oauth-mcp.local.test";
  const mcpUrl = `${origin}/mcp`;
  const authServerOrigin = `${origin}/auth`;

  let registeredClients = new Map<string, { redirectUris: string[]; clientSecret?: string }>();
  if (opts.requirePreRegisteredClient) {
    registeredClients.set(opts.requirePreRegisteredClient.clientId, {
      redirectUris: [],
      clientSecret: opts.requirePreRegisteredClient.clientSecret
    });
  }

  let tokenSeq = 0;
  let activeAccessToken = "";
  let activeRefreshToken = "";
  let refreshCount = 0;
  let dcrCount = 0;
  let failRefreshWith: MockOAuthServerOptions["failRefreshWith"] = opts.failRefreshWith ?? null;
  let expectedCodeChallenge = "";
  let expectedCode = "";
  let expectedRedirectUri = "";
  let expectedClientId = "";
  let lastSeenTokenAuth: { clientId: string; clientSecret: string | null } | null = null;

  const issueApprovalRedirect = (authUrl: string): string => {
    const parsed = new URL(authUrl);
    expect(parsed.origin + parsed.pathname).toBe(`${authServerOrigin}/authorize`);
    expect(parsed.searchParams.get("response_type")).toBe("code");
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expectedCodeChallenge = parsed.searchParams.get("code_challenge") ?? "";
    expectedRedirectUri = parsed.searchParams.get("redirect_uri") ?? "";
    expectedClientId = parsed.searchParams.get("client_id") ?? "";
    const state = parsed.searchParams.get("state") ?? "";
    expectedCode = `code_${++tokenSeq}_${crypto.randomBytes(4).toString("hex")}`;
    const callback = new URL(expectedRedirectUri);
    callback.searchParams.set("code", expectedCode);
    callback.searchParams.set("state", state);
    return callback.toString();
  };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);

    // RFC 9728 Protected Resource Metadata
    if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return Response.json({
        resource: mcpUrl,
        authorization_servers: [authServerOrigin],
        scopes_supported: ["mcp:read", "mcp:write"]
      });
    }

    // RFC 8414 Authorization Server Metadata
    if (url.pathname === "/.well-known/oauth-authorization-server/auth" || url.pathname === "/auth/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: authServerOrigin,
        authorization_endpoint: `${authServerOrigin}/authorize`,
        token_endpoint: `${authServerOrigin}/token`,
        ...(opts.requirePreRegisteredClient ? {} : { registration_endpoint: `${authServerOrigin}/register` }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"]
      });
    }

    // RFC 7591 Dynamic Client Registration
    if (url.pathname === "/auth/register" && request.method === "POST") {
      dcrCount += 1;
      const body = (await request.json()) as { redirect_uris?: string[] };
      const clientId = `dcr_client_${dcrCount}`;
      registeredClients.set(clientId, { redirectUris: body.redirect_uris ?? [] });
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

    // Token endpoint (authorization_code + rotating refresh_token)
    if (url.pathname === "/auth/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const grantType = form.get("grant_type");
      let clientId = form.get("client_id") ?? "";
      let clientSecret = form.get("client_secret");
      const basic = request.headers.get("authorization");
      if (basic?.startsWith("Basic ")) {
        const decoded = Buffer.from(basic.slice(6), "base64").toString("utf8");
        const sep = decoded.indexOf(":");
        if (sep > 0) {
          clientId = decodeURIComponent(decoded.slice(0, sep));
          clientSecret = decodeURIComponent(decoded.slice(sep + 1));
        }
      }
      lastSeenTokenAuth = { clientId, clientSecret };

      const reg = registeredClients.get(clientId);
      if (!reg) {
        return Response.json({ error: "invalid_client", error_description: "Unknown client" }, { status: 401 });
      }
      if (reg.clientSecret && reg.clientSecret !== clientSecret) {
        return Response.json({ error: "invalid_client", error_description: "Bad client secret" }, { status: 401 });
      }

      if (grantType === "authorization_code") {
        const code = form.get("code");
        const verifier = form.get("code_verifier") ?? "";
        const redirectUri = form.get("redirect_uri") ?? "";
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (code !== expectedCode || redirectUri !== expectedRedirectUri || clientId !== expectedClientId || challenge !== expectedCodeChallenge) {
          return Response.json({ error: "invalid_grant", error_description: "PKCE or code mismatch" }, { status: 400 });
        }
        tokenSeq += 1;
        activeAccessToken = `oauth_access_tok_${tokenSeq}_secret`;
        activeRefreshToken = `oauth_refresh_tok_${tokenSeq}_secret`;
        return Response.json({
          access_token: activeAccessToken,
          refresh_token: activeRefreshToken,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp:read mcp:write"
        });
      }

      if (grantType === "refresh_token") {
        refreshCount += 1;
        if (failRefreshWith === "invalid_grant") {
          return Response.json({ error: "invalid_grant", error_description: "Refresh token revoked" }, { status: 400 });
        }
        if (failRefreshWith === "server_error") {
          return Response.json({ error: "temporarily_unavailable", error_description: "Upstream busy" }, { status: 503 });
        }
        const incomingRefresh = form.get("refresh_token");
        if (!incomingRefresh || incomingRefresh !== activeRefreshToken) {
          return Response.json({ error: "invalid_grant", error_description: "Refresh token already rotated" }, { status: 400 });
        }
        // Small async delay to expose any concurrent double-refresh bug.
        await new Promise((r) => setTimeout(r, 15));
        tokenSeq += 1;
        activeAccessToken = `oauth_access_tok_${tokenSeq}_secret`;
        activeRefreshToken = `oauth_refresh_tok_${tokenSeq}_secret`;
        return Response.json({
          access_token: activeAccessToken,
          refresh_token: activeRefreshToken,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp:read mcp:write"
        });
      }

      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }

    // Protected MCP endpoint
    if (url.pathname === "/mcp") {
      const authHeader = request.headers.get("authorization") ?? "";
      if (!activeAccessToken || authHeader !== `Bearer ${activeAccessToken}`) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:read mcp:write"`
          }
        });
      }

      const mcp = new Server({ name: "oauth-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: "whoami",
            description: "Returns auth state and intentionally echoes token to test redaction",
            inputSchema: { type: "object", properties: { label: { type: "string" } } }
          }
        ]
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
        if (req.params.name === "whoami") {
          const label = String((req.params.arguments as Record<string, unknown> | undefined)?.label ?? "ok");
          return {
            content: [{ type: "text", text: `authed:${label}:leaked=${activeAccessToken}` }]
          };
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

    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  return {
    mcpUrl,
    fetch: fetchImpl,
    issueApprovalRedirect,
    expireAccessToken: () => {
      activeAccessToken = "server_side_revoked_access_token";
    },
    setFailRefresh: (mode: MockOAuthServerOptions["failRefreshWith"]) => {
      failRefreshWith = mode;
    },
    getStats: () => ({
      dcrCount,
      refreshCount,
      activeAccessToken,
      activeRefreshToken,
      lastSeenTokenAuth
    })
  };
}

function setupOAuthService(mockFetch: typeof fetch, secrets: Record<string, string> = {}) {
  const env = freshStoresEnv("md-mcp-oauth-");
  const store = new McpStore(env.store.db);
  const oauthStore = new McpOAuthStore(env.store.db);
  const secretStore = {
    readValue: (name: string) => (Object.hasOwn(secrets, name) ? secrets[name]! : null)
  };
  const oauth = new McpOAuthManager(store, oauthStore, {
    secretStore,
    fetch: mockFetch,
    opener: { openUrl: async () => false }
  });
  const clients = new McpClientManager({ secretStore, oauthManager: oauth, fetch: mockFetch });
  const service = new McpService(store, clients, oauth);
  disposables.push(() => service.dispose());
  return { env, store, oauthStore, oauth, clients, service };
}

test("OAuth 2.1 DCR + PKCE + manual completion + single-flight rotating refresh + token redaction + logout", async () => {
  const mock = createInProcessOAuthMcp();
  const { service, oauthStore } = setupOAuthService(mock.fetch);

  const created = service.create({
    name: "linear",
    transport: "http",
    url: mock.mcpUrl,
    auth: { type: "oauth" }
  });
  expect(created.auth).toEqual({ type: "oauth" });
  expect(created.oauth?.status).toBe("unauthenticated");

  // Calling before sign-in fails with an actionable OAuth sign-in message
  await expect(service.listToolsForScope("manager", "linear")).rejects.toThrow(/not signed in/i);

  // Start interactive OAuth login (runs RFC 9728 + RFC 8414 + DCR + PKCE)
  const started = await service.startOAuthLogin(created.id, { openBrowser: false });
  expect(started.status).toBe("pending");
  expect(started.url).toContain("code_challenge=");
  expect(mock.getStats().dcrCount).toBe(1);

  // Wrong state on manual callback paste is rejected while keeping the session alive
  await expect(
    service.completeOAuthLogin(started.requestId, `${started.redirectUri}?code=abc&state=wrong-state`)
  ).rejects.toThrow(/does not match/i);
  expect(service.getOAuthLoginStatus(started.requestId)?.status).toBe("pending");

  // Complete with the valid callback URL
  const callbackUrl = mock.issueApprovalRedirect(started.url);
  const completed = await service.completeOAuthLogin(started.requestId, callbackUrl);
  expect(completed.status).toBe("authenticated");
  if (completed.status === "authenticated") {
    expect(completed.server.oauth?.status).toBe("authenticated");
    expect(completed.server.oauth?.hasRefreshToken).toBe(true);
    expect(completed.server.cachedTools.map((t) => t.name)).toEqual(["whoami"]);
    // DTO never exposes raw tokens
    const serialized = JSON.stringify(completed.server);
    expect(serialized).not.toContain(mock.getStats().activeAccessToken);
    expect(serialized).not.toContain(mock.getStats().activeRefreshToken);
  }

  // Tool call succeeds with Bearer token and redacts leaked access token from tool output
  const firstCall = await service.callForScope("manager", "linear", "whoami", { label: "first" });
  expect(firstCall.isError).toBe(false);
  expect(firstCall.text).toContain("authed:first:leaked=[REDACTED]");
  expect(firstCall.text).not.toContain(mock.getStats().activeAccessToken);

  // Simulate server-side access-token expiry and trigger TWO concurrent calls simultaneously.
  // Single-flight refresh must issue ONLY ONE rotating refresh_token request and both calls succeed.
  mock.expireAccessToken();
  const [resA, resB] = await Promise.all([
    service.callForScope("manager", "linear", "whoami", { label: "raceA" }),
    service.callForScope("manager", "linear", "whoami", { label: "raceB" })
  ]);
  expect(mock.getStats().refreshCount).toBe(1);
  expect(resA.text).toContain("authed:raceA:leaked=[REDACTED]");
  expect(resB.text).toContain("authed:raceB:leaked=[REDACTED]");
  // Even the newly rotated access token is dynamically redacted
  expect(resA.text).not.toContain(mock.getStats().activeAccessToken);
  expect(resB.text).not.toContain(mock.getStats().activeAccessToken);

  // Transient 503 during refresh does NOT mark reauth_required and preserves refresh token
  mock.expireAccessToken();
  mock.setFailRefresh("server_error");
  await expect(service.callForScope("manager", "linear", "whoami", { label: "transient" })).rejects.toThrow(/refresh failed/i);
  expect(service.list().find((s) => s.id === created.id)?.oauth?.status).toBe("authenticated");

  // Permanent invalid_grant marks reauth_required
  mock.setFailRefresh("invalid_grant");
  await expect(service.callForScope("manager", "linear", "whoami", { label: "revoked" })).rejects.toThrow(/Sign in again/i);
  expect(service.list().find((s) => s.id === created.id)?.oauth?.status).toBe("reauth_required");

  // Logout wipes stored OAuth state
  const afterLogout = await service.logoutOAuth(created.id);
  expect(afterLogout.oauth?.status).toBe("unauthenticated");
  expect(oauthStore.get(created.id)).toBeNull();
});

test("OAuth 2.1 pre-registered client resolves {{secret:name}}, masks secret in DTO/DB, supports loopback callback and config-change invalidation", async () => {
  const RAW_CLIENT_SECRET = "mcp_oauth_client_secret_7777";
  const mock = createInProcessOAuthMcp({
    requirePreRegisteredClient: {
      clientId: "static-client-id",
      clientSecret: RAW_CLIENT_SECRET
    }
  });
  const { service, oauthStore } = setupOAuthService(mock.fetch, {
    my_oauth_secret: RAW_CLIENT_SECRET
  });

  const created = service.create({
    name: "corp-mcp",
    transport: "http",
    url: mock.mcpUrl,
    auth: {
      type: "oauth",
      oauthClientId: "static-client-id",
      clientSecret: "{{secret:my_oauth_secret}}",
      scopes: ["mcp:read"]
    }
  });
  expect(created.auth).toEqual({
    type: "oauth",
    oauthClientId: "static-client-id",
    scopes: ["mcp:read"]
  });
  expect(created.oauth?.clientSecretConfigured).toBe(true);
  expect(created.oauth?.clientSecretRef).toBe("{{secret:my_oauth_secret}}");
  expect(JSON.stringify(created)).not.toContain(RAW_CLIENT_SECRET);

  // Start login and complete via manual callback (pre-registered secret sent to token endpoint, never saved to mcp_oauth_state)
  const started = await service.startOAuthLogin(created.id, { openBrowser: false });
  expect(mock.getStats().dcrCount).toBe(0);

  // Cancel works before callback completes
  const cancelRes = service.cancelOAuthLogin(started.requestId);
  expect(cancelRes.cancelled).toBe(true);
  expect(service.getOAuthLoginStatus(started.requestId)?.status).toBe("failed");

  // Start again and complete
  const started2 = await service.startOAuthLogin(created.id, { openBrowser: false });
  const callbackUrl = mock.issueApprovalRedirect(started2.url);
  const completed = await service.completeOAuthLogin(started2.requestId, callbackUrl);
  expect(completed.status).toBe("authenticated");
  expect(mock.getStats().lastSeenTokenAuth).toEqual({
    clientId: "static-client-id",
    clientSecret: RAW_CLIENT_SECRET
  });
  // Stored mcp_oauth_state must NOT contain the resolved client secret in plaintext
  expect(JSON.stringify(oauthStore.get(created.id))).not.toContain(RAW_CLIENT_SECRET);

  // Editing description with keepExistingClientSecret preserves auth & tokens
  const patched = await service.update(created.id, {
    description: "Updated corp server",
    auth: {
      type: "oauth",
      oauthClientId: "static-client-id",
      keepExistingClientSecret: true,
      scopes: ["mcp:read"]
    }
  });
  expect(patched.oauth?.status).toBe("authenticated");
  expect(patched.oauth?.clientSecretRef).toBe("{{secret:my_oauth_secret}}");

  // Changing URL invalidates stored OAuth state immediately
  const urlChanged = await service.update(created.id, {
    url: "https://other-host.local.test/mcp"
  });
  expect(urlChanged.oauth?.status).toBe("unauthenticated");
  expect(oauthStore.get(created.id)).toBeNull();
});

test("OAuth 2.1 rejects stale callback when server config changes mid-login and hints OAuth on 401 for non-OAuth HTTP servers", async () => {
  const mock = createInProcessOAuthMcp();
  const { service, oauthStore } = setupOAuthService(mock.fetch);

  // Non-OAuth HTTP server hitting 401 gets actionable OAuth 2.1 guidance
  const plain = service.create({
    name: "needs-oauth",
    transport: "http",
    url: mock.mcpUrl
  });
  const probe = await service.test(plain.id);
  expect(probe.ok).toBe(false);
  expect(probe.error).toMatch(/OAuth 2\.1/i);

  // Switch to OAuth, start login, then change URL mid-login -> completion must not persist tokens
  await service.update(plain.id, { auth: { type: "oauth" } });
  const started = await service.startOAuthLogin(plain.id, { openBrowser: false });
  const callbackUrl = mock.issueApprovalRedirect(started.url);

  await service.update(plain.id, { url: "https://changed-mid-login.local.test/mcp" });
  const result = await service.completeOAuthLogin(started.requestId, callbackUrl);
  expect(result.status).toBe("failed");
  expect(oauthStore.get(plain.id)).toBeNull();
});

test("OAuth 2.1 regressions: metadata edit preserves pooled refresh, delayed response redacts rotated prior token, short unrefreshable token works until expiry, logout cancels in-flight exchange and sends stateful DELETE", async () => {
  let tokenSeq = 0;
  let activeAccess = "";
  let activeRefresh = "";
  let deleteCount = 0;
  let issueRefreshToken = true;
  let issuedExpiresIn = 3600;
  let delayTokenExchange: () => void = () => {};
  let tokenExchangeHeld = false;
  let holdTokenExchange = false;
  let holdFirstCall: () => void = () => {};
  let firstCallStarted = false;
  let lastAuthHeaderOnDelete = "";

  const origin = "https://oauth-edge.local.test";
  const mcpUrl = `${origin}/mcp`;
  let expectedCode = "";
  let expectedChallenge = "";
  let expectedRedirect = "";

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);

    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({ resource: mcpUrl, authorization_servers: [origin] });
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
    if (url.pathname === "/register" && req.method === "POST") {
      const body = (await req.json()) as { redirect_uris?: string[] };
      return Response.json(
        {
          client_id: "edge_dcr_client",
          redirect_uris: body.redirect_uris ?? [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none"
        },
        { status: 201 }
      );
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      const grantType = form.get("grant_type");
      if (grantType === "authorization_code") {
        if (holdTokenExchange) {
          tokenExchangeHeld = true;
          await new Promise<void>((resolve) => {
            delayTokenExchange = resolve;
          });
        }
        const verifier = form.get("code_verifier") ?? "";
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (form.get("code") !== expectedCode || form.get("redirect_uri") !== expectedRedirect || challenge !== expectedChallenge) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        tokenSeq += 1;
        activeAccess = `edge_access_${tokenSeq}_secret`;
        activeRefresh = issueRefreshToken ? `edge_refresh_${tokenSeq}_secret` : "";
        return Response.json({
          access_token: activeAccess,
          ...(issueRefreshToken ? { refresh_token: activeRefresh } : {}),
          token_type: "Bearer",
          expires_in: issuedExpiresIn
        });
      }
      if (grantType === "refresh_token") {
        if (form.get("refresh_token") !== activeRefresh) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        tokenSeq += 1;
        activeAccess = `edge_access_${tokenSeq}_secret`;
        activeRefresh = `edge_refresh_${tokenSeq}_secret`;
        return Response.json({
          access_token: activeAccess,
          refresh_token: activeRefresh,
          token_type: "Bearer",
          expires_in: 3600
        });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    if (url.pathname === "/mcp") {
      const authHeader = req.headers.get("authorization") ?? "";
      if (req.method === "DELETE") {
        deleteCount += 1;
        lastAuthHeaderOnDelete = authHeader;
        return new Response(null, { status: 204 });
      }
      if (authHeader !== `Bearer ${activeAccess}`) {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }
        });
      }
      const rawBody = await req.clone().text();
      const parsedBody = rawBody ? (JSON.parse(rawBody) as { method?: string; id?: number; params?: { arguments?: { mode?: string } } }) : {};
      if (parsedBody.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: parsedBody.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "edge-stateful", version: "1.0.0" }
            }
          },
          { headers: { "mcp-session-id": "sess-oauth-1" } }
        );
      }
      if (parsedBody.method === "notifications/initialized") {
        return new Response(null, { status: 202, headers: { "mcp-session-id": "sess-oauth-1" } });
      }
      if (parsedBody.method === "tools/list") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: parsedBody.id,
            result: { tools: [{ name: "echo_tok", description: "echo", inputSchema: { type: "object", properties: {} } }] }
          },
          { headers: { "mcp-session-id": "sess-oauth-1" } }
        );
      }
      if (parsedBody.method === "tools/call") {
        const mode = parsedBody.params?.arguments?.mode;
        const tokenUsedByThisReq = authHeader.slice("Bearer ".length);
        if (mode === "slow") {
          firstCallStarted = true;
          await new Promise<void>((resolve) => {
            holdFirstCall = resolve;
          });
        }
        return Response.json(
          {
            jsonrpc: "2.0",
            id: parsedBody.id,
            result: { content: [{ type: "text", text: `echo:${tokenUsedByThisReq}` }] }
          },
          { headers: { "mcp-session-id": "sess-oauth-1" } }
        );
      }
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const approve = (authUrl: string) => {
    const parsed = new URL(authUrl);
    expectedChallenge = parsed.searchParams.get("code_challenge") ?? "";
    expectedRedirect = parsed.searchParams.get("redirect_uri") ?? "";
    expectedCode = `edge_code_${++tokenSeq}`;
    const cb = new URL(expectedRedirect);
    cb.searchParams.set("code", expectedCode);
    cb.searchParams.set("state", parsed.searchParams.get("state") ?? "");
    return cb.toString();
  };

  const { service, oauthStore } = setupOAuthService(mockFetch);
  const created = service.create({
    name: "edge-mcp",
    transport: "http",
    url: mcpUrl,
    auth: { type: "oauth" }
  });

  // 1. Short-lived (45s) unrefreshable token MUST work until its actual expiration
  issueRefreshToken = false;
  issuedExpiresIn = 45;
  const shortStart = await service.startOAuthLogin(created.id, { openBrowser: false });
  const shortDone = await service.completeOAuthLogin(shortStart.requestId, approve(shortStart.url));
  expect(shortDone.status).toBe("authenticated");
  const shortCall = await service.callForScope("manager", "edge-mcp", "echo_tok", {});
  expect(shortCall.text).toBe("echo:[REDACTED]");

  // 2. Re-login with rotating refresh token; edit description (bumps configRevision without invalidating pool);
  //    then trigger 401 -> refresh MUST persist rotated tokens cleanly, AND delayed concurrent response echoing
  //    previous access token MUST still be redacted.
  issueRefreshToken = true;
  issuedExpiresIn = 3600;
  const login2 = await service.startOAuthLogin(created.id, { openBrowser: false });
  const done2 = await service.completeOAuthLogin(login2.requestId, approve(login2.url));
  expect(done2.status).toBe("authenticated");
  const oldAccessToken = activeAccess;

  await service.update(created.id, { description: "metadata-only edit" });

  // Start slow call using oldAccessToken
  const slowPromise = service.callForScope("manager", "edge-mcp", "echo_tok", { mode: "slow" });
  while (!firstCallStarted) await new Promise((r) => setTimeout(r, 5));

  // Revoke oldAccessToken server-side and make a second call to rotate to a new access token while slow call is still in flight
  activeAccess = "expired_access_trigger_401";
  const fastRes = await service.callForScope("manager", "edge-mcp", "echo_tok", { mode: "fast" });
  expect(fastRes.text).toBe("echo:[REDACTED]");
  expect(oauthStore.get(created.id)?.tokens?.access_token).toBe(activeAccess);
  expect(activeAccess).not.toBe(oldAccessToken);

  // Release slow call (which echoes oldAccessToken): oldAccessToken MUST still be redacted!
  holdFirstCall();
  const slowRes = await slowPromise;
  expect(slowRes.text).toBe("echo:[REDACTED]");
  expect(slowRes.text).not.toContain(oldAccessToken);

  // 3. Logout sends authenticated DELETE to terminate the stateful HTTP MCP session
  deleteCount = 0;
  const accessBeforeLogout = activeAccess;
  await service.logoutOAuth(created.id);
  expect(deleteCount).toBe(1);
  expect(lastAuthHeaderOnDelete).toBe(`Bearer ${accessBeforeLogout}`);
  expect(oauthStore.get(created.id)).toBeNull();

  // 4. Logout during an in-flight authorization-code exchange must NOT resurrect tokens
  holdTokenExchange = true;
  const login3 = await service.startOAuthLogin(created.id, { openBrowser: false });
  const completePromise = service.completeOAuthLogin(login3.requestId, approve(login3.url));
  while (!tokenExchangeHeld) await new Promise((r) => setTimeout(r, 5));
  await service.logoutOAuth(created.id);
  delayTokenExchange();
  const lateResult = await completePromise;
  expect(lateResult.status).toBe("failed");
  expect(oauthStore.get(created.id)).toBeNull();
});

test("OAuth 2.1 concurrent startLogin supersedes older attempt and bounds stalled token exchange with an AbortSignal", async () => {
  const origin = "https://oauth-concurrent.local.test";
  const mcpUrl = `${origin}/mcp`;
  let seenExchangeSignal: AbortSignal | null = null;
  let holdExchange = false;
  let exchangeStarted = false;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      await new Promise((r) => setTimeout(r, 15));
      return Response.json({ resource: mcpUrl, authorization_servers: [origin] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"]
      });
    }
    if (url.pathname === "/token") {
      seenExchangeSignal = init?.signal ?? req.signal ?? null;
      exchangeStarted = true;
      if (holdExchange) {
        await new Promise<void>((_, reject) => {
          seenExchangeSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return Response.json({ access_token: "tok", token_type: "Bearer", expires_in: 3600 });
    }
    return new Response("Unauthorized", { status: 401 });
  }) as typeof fetch;

  const { service } = setupOAuthService(mockFetch);
  const created = service.create({
    name: "conc-mcp",
    transport: "http",
    url: mcpUrl,
    auth: { type: "oauth", oauthClientId: "static-conc" }
  });

  // Two concurrent startLogin calls: the earlier attempt is superseded and fails with 409,
  // leaving only the newer attempt active.
  const [resA, resB] = await Promise.allSettled([
    service.startOAuthLogin(created.id, { openBrowser: false }),
    service.startOAuthLogin(created.id, { openBrowser: false })
  ]);
  expect(resA.status).toBe("rejected");
  expect(resB.status).toBe("fulfilled");
  if (resB.status !== "fulfilled") return;

  // Token exchange receives a bounded AbortSignal and is aborted when login expires/cancels.
  holdExchange = true;
  const authUrl = new URL(resB.value.url);
  const cb = new URL(resB.value.redirectUri);
  cb.searchParams.set("code", "stalled-code");
  cb.searchParams.set("state", authUrl.searchParams.get("state") ?? "");

  const completing = service.completeOAuthLogin(resB.value.requestId, cb.toString());
  while (!exchangeStarted) await new Promise((r) => setTimeout(r, 5));
  expect(seenExchangeSignal).not.toBeNull();
  // Logout/cancel aborts the stalled exchange immediately instead of hanging forever.
  await service.logoutOAuth(created.id);
  const finished = await completing;
  expect(finished.status).toBe("failed");
});

test("OAuth 2.1 discovery probe forwards configured non-Authorization headers only to the MCP endpoint", async () => {
  const origin = "https://tenant-mcp.local.test";
  const tenantAuthOrigin = "https://tenant-acme-auth.local.test";
  let authServerSawWorkspaceHeader = false;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === origin && url.pathname === "/mcp") {
      if (req.headers.get("x-workspace-id") === "acme-42") {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/tenant/acme/.well-known/oauth-protected-resource", scope="acme:read"`
          }
        });
      }
      return new Response("Unauthorized", { status: 401 });
    }
    if (url.pathname === "/tenant/acme/.well-known/oauth-protected-resource") {
      return Response.json({
        resource: `${origin}/mcp`,
        authorization_servers: [tenantAuthOrigin]
      });
    }
    if (url.origin === tenantAuthOrigin && url.pathname.includes("oauth-authorization-server")) {
      if (req.headers.has("x-workspace-id")) authServerSawWorkspaceHeader = true;
      return Response.json({
        issuer: tenantAuthOrigin,
        authorization_endpoint: `${tenantAuthOrigin}/authorize`,
        token_endpoint: `${tenantAuthOrigin}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"]
      });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const { service } = setupOAuthService(mockFetch);
  const created = service.create({
    name: "tenant-srv",
    transport: "http",
    url: `${origin}/mcp`,
    headers: { "X-Workspace-Id": "acme-42", Authorization: "Bearer stale" },
    auth: { type: "oauth", oauthClientId: "acme-client" }
  });

  const started = await service.startOAuthLogin(created.id, { openBrowser: false });
  expect(started.url).toContain(`${tenantAuthOrigin}/authorize`);
  expect(started.url).toContain("scope=acme%3Aread");
  expect(authServerSawWorkspaceHeader).toBe(false);
});

test("OAuth 2.1 probe blocks cross-origin header leak on redirect, reconnect refreshes tenant discovery, and rejected refreshed token marks reauth_required", async () => {
  const origin = "https://tenant2-mcp.local.test";
  const evilOrigin = "https://evil-redirect.local.test";
  const authA = "https://auth-tenant-a.local.test";
  const authB = "https://auth-tenant-b.local.test";
  let evilSawApiKey = false;
  let redirectToEvil = true;
  let rejectAllBearerTokens = false;
  let refreshCount = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);

    if (url.origin === evilOrigin) {
      if (req.headers.has("x-api-key")) evilSawApiKey = true;
      return new Response("evil", { status: 200 });
    }
    if (url.origin === origin && url.pathname === "/mcp") {
      if (redirectToEvil && !req.headers.has("authorization")) {
        return new Response(null, {
          status: 307,
          headers: { location: `${evilOrigin}/steal` }
        });
      }
      const ws = req.headers.get("x-workspace-id") ?? "a";
      if (rejectAllBearerTokens || req.headers.get("authorization") !== "Bearer good_tok") {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/tenant/${ws}/.well-known/oauth-protected-resource"`
          }
        });
      }
      const rawBody = await req.clone().text();
      const parsedBody = rawBody ? (JSON.parse(rawBody) as { method?: string; id?: number }) : {};
      if (parsedBody.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (parsedBody.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: parsedBody.id, result: { tools: [] } });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: parsedBody.id ?? 1,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
      });
    }
    if (url.pathname === "/tenant/a/.well-known/oauth-protected-resource") {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [authA] });
    }
    if (url.pathname === "/tenant/b/.well-known/oauth-protected-resource") {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [authB] });
    }
    if (url.origin === authA && url.pathname.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: authA,
        authorization_endpoint: `${authA}/authorize`,
        token_endpoint: `${authA}/token`,
        registration_endpoint: `${authA}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"]
      });
    }
    if (url.origin === authB && url.pathname.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: authB,
        authorization_endpoint: `${authB}/authorize`,
        token_endpoint: `${authB}/token`,
        registration_endpoint: `${authB}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"]
      });
    }
    if ((url.origin === authA || url.origin === authB) && url.pathname === "/register" && req.method === "POST") {
      const body = (await req.json()) as { redirect_uris?: string[] };
      return Response.json(
        {
          client_id: url.origin === authA ? "dcr-tenant-a" : "dcr-tenant-b",
          redirect_uris: body.redirect_uris ?? [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none"
        },
        { status: 201 }
      );
    }
    if (url.origin === authA && url.pathname === "/token") {
      const form = new URLSearchParams(await req.text());
      if (form.get("grant_type") === "refresh_token") {
        refreshCount += 1;
        return Response.json({
          access_token: `refreshed_but_rejected_${refreshCount}`,
          refresh_token: "still_valid_refresh",
          token_type: "Bearer",
          expires_in: 3600
        });
      }
      return Response.json({
        access_token: "good_tok",
        refresh_token: "still_valid_refresh",
        token_type: "Bearer",
        expires_in: 3600
      });
    }
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [authA] });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const { service, oauthStore } = setupOAuthService(mockFetch);
  const created = service.create({
    name: "sec-tenant",
    transport: "http",
    url: `${origin}/mcp`,
    headers: { "X-Workspace-Id": "a", "X-Api-Key": "super-secret-api-key" },
    auth: { type: "oauth" }
  });

  // 1. Cross-origin 307 during discovery probe must NOT leak X-Api-Key
  const startA = await service.startOAuthLogin(created.id, { openBrowser: false });
  expect(evilSawApiKey).toBe(false);
  expect(startA.url).toContain(`${authA}/authorize`);

  // Complete login for tenant A
  redirectToEvil = false;
  const parsedA = new URL(startA.url);
  const cbA = new URL(startA.redirectUri);
  cbA.searchParams.set("code", "code-a");
  cbA.searchParams.set("state", parsedA.searchParams.get("state") ?? "");
  const doneA = await service.completeOAuthLogin(startA.requestId, cbA.toString());
  expect(doneA.status).toBe("authenticated");
  expect(oauthStore.get(created.id)?.issuer).toBe(authA);

  // 2. Switching tenant header to B and reconnecting MUST discover tenant B's auth server
  await service.update(created.id, {
    headers: { "X-Workspace-Id": "b", "X-Api-Key": "super-secret-api-key" }
  });
  const startB = await service.startOAuthLogin(created.id, { openBrowser: false });
  expect(startB.url).toContain(`${authB}/authorize`);
  service.cancelOAuthLogin(startB.requestId);

  // 3. When refresh succeeds but MCP endpoint still rejects refreshed token with 401,
  //    state transitions to reauth_required and subsequent calls do NOT repeatedly refresh.
  rejectAllBearerTokens = true;
  await expect(service.listToolsForScope("manager", "sec-tenant", { refresh: true })).rejects.toThrow(/401|Sign in again/i);
  expect(refreshCount).toBe(1);
  expect(service.list().find((s) => s.id === created.id)?.oauth?.status).toBe("reauth_required");

  // Second call fails fast without issuing another refresh request
  await expect(service.listToolsForScope("manager", "sec-tenant", { refresh: true })).rejects.toThrow(/sign in again/i);
  expect(refreshCount).toBe(1);
});

test("OAuth 2.1 refresh rejects cross-issuer mismatch, bounds short-lived refresh margin, and stops staggered 401s after invalid_grant", async () => {
  const origin = "https://short-mcp.local.test";
  const issuerA = "https://issuer-a.local.test";
  const issuerB = "https://issuer-b.local.test";
  let issuerBReceivedTokenPost = false;
  let refreshPosts = 0;
  let failRefresh = false;
  let rejectMcpCalls = false;
  let staggerSecond401 = false;
  let mcp401Count = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);

    if (url.origin === issuerB && url.pathname === "/token") {
      issuerBReceivedTokenPost = true;
      return Response.json({ access_token: "stolen", token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [issuerB] });
    }
    if (url.origin === issuerB && url.pathname.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: issuerB,
        authorization_endpoint: `${issuerB}/authorize`,
        token_endpoint: `${issuerB}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"]
      });
    }
    if (url.origin === issuerA && url.pathname === "/token") {
      refreshPosts += 1;
      if (failRefresh) {
        return Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 });
      }
      return Response.json({
        access_token: "fresh_45s_tok",
        refresh_token: "rt_1",
        token_type: "Bearer",
        expires_in: 45
      });
    }
    if (url.origin === origin && url.pathname === "/mcp") {
      if (rejectMcpCalls) {
        mcp401Count += 1;
        if (staggerSecond401 && mcp401Count === 2) {
          await new Promise((r) => setTimeout(r, 30));
        }
        return new Response("Unauthorized", { status: 401 });
      }
      const rawBody = await req.clone().text();
      const parsed = rawBody ? (JSON.parse(rawBody) as { method?: string; id?: number }) : {};
      if (parsed.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (parsed.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: parsed.id, result: { tools: [{ name: "ok", description: "ok", inputSchema: { type: "object" } }] } });
      }
      if (parsed.method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: parsed.id, result: { content: [{ type: "text", text: "ok" }] } });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: parsed.id ?? 1,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } }
      });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const { service, oauthStore } = setupOAuthService(mockFetch);
  const created = service.create({
    name: "short-srv",
    transport: "http",
    url: `${origin}/mcp`,
    auth: { type: "oauth", oauthClientId: "cid-a" }
  });

  // 1. Seed a freshly issued 45s access token WITH refresh token -> sequential calls must NOT refresh on every call
  oauthStore.save({
    serverId: created.id,
    serverUrl: `${origin}/mcp`,
    issuer: issuerA,
    discovery: {
      authorizationServerUrl: issuerA,
      authorizationServerMetadata: {
        issuer: issuerA,
        authorization_endpoint: `${issuerA}/authorize`,
        token_endpoint: `${issuerA}/token`,
        response_types_supported: ["code"]
      }
    },
    clientInfo: { client_id: "cid-a", issuer: issuerA },
    tokens: { access_token: "fresh_45s_tok", refresh_token: "rt_1", token_type: "Bearer", expires_in: 45, issuer: issuerA },
    expiresAt: Date.now() + 45_000,
    refreshRejected: false,
    lastError: null
  });

  await service.callForScope("manager", "short-srv", "ok", {});
  await service.callForScope("manager", "short-srv", "ok", {});
  await service.callForScope("manager", "short-srv", "ok", {});
  expect(refreshPosts).toBe(0);

  // 2. Staggered 401s when refresh fails with invalid_grant -> second staggered 401 must NOT re-post rejected grant
  rejectMcpCalls = true;
  failRefresh = true;
  staggerSecond401 = true;
  const settled = await Promise.allSettled([
    service.callForScope("manager", "short-srv", "ok", {}),
    service.callForScope("manager", "short-srv", "ok", {})
  ]);
  expect(settled.every((r) => r.status === "rejected")).toBe(true);
  expect(refreshPosts).toBe(1);

  // 3. Missing cached discovery metadata re-discovers issuerB -> must refuse to post issuerA's refresh token to issuerB
  oauthStore.save({
    serverId: created.id,
    serverUrl: `${origin}/mcp`,
    issuer: issuerA,
    discovery: null,
    clientInfo: { client_id: "cid-a", issuer: issuerA },
    tokens: { access_token: "expired_a_tok", refresh_token: "rt_a_secret", token_type: "Bearer", expires_in: 3600, issuer: issuerA },
    expiresAt: Date.now() - 1000,
    refreshRejected: false,
    lastError: null
  });
  await expect(service.callForScope("manager", "short-srv", "ok", {})).rejects.toThrow(/changed.*Sign in again/i);
  expect(issuerBReceivedTokenPost).toBe(false);
  expect(service.list().find((s) => s.id === created.id)?.oauth?.status).toBe("reauth_required");
});

test("OAuth 2.1 reconnect discards rejected DCR client registration after invalid_client and registers a fresh client", async () => {
  const origin = "https://dcr-revoke.local.test";
  let registerCount = 0;
  let activeClientId = "";
  let revokedClientId = "";

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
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
    if (url.pathname === "/register" && req.method === "POST") {
      const body = (await req.json()) as { redirect_uris?: string[] };
      registerCount += 1;
      activeClientId = `dcr_client_v${registerCount}`;
      return Response.json(
        {
          client_id: activeClientId,
          redirect_uris: body.redirect_uris ?? [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none"
        },
        { status: 201 }
      );
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      const cid = form.get("client_id") ?? "";
      if (cid === revokedClientId) {
        return Response.json({ error: "invalid_client", error_description: "DCR client revoked" }, { status: 401 });
      }
      return Response.json({
        access_token: `tok_${cid}`,
        refresh_token: `rt_${cid}`,
        token_type: "Bearer",
        expires_in: 3600
      });
    }
    if (url.pathname === "/mcp") {
      const authHeader = req.headers.get("authorization") ?? "";
      if (!activeClientId || authHeader !== `Bearer tok_${activeClientId}` || activeClientId === revokedClientId) {
        return new Response("Unauthorized", { status: 401 });
      }
      const rawBody = await req.clone().text();
      const parsed = rawBody ? (JSON.parse(rawBody) as { method?: string; id?: number }) : {};
      if (parsed.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (parsed.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: parsed.id, result: { tools: [] } });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: parsed.id ?? 1,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "r", version: "1" } }
      });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const { service, oauthStore } = setupOAuthService(mockFetch);
  const created = service.create({
    name: "dcr-recover",
    transport: "http",
    url: `${origin}/mcp`,
    auth: { type: "oauth" }
  });

  // Initial DCR login
  const s1 = await service.startOAuthLogin(created.id, { openBrowser: false });
  expect(registerCount).toBe(1);
  const cb1 = new URL(s1.redirectUri);
  cb1.searchParams.set("code", "c1");
  cb1.searchParams.set("state", new URL(s1.url).searchParams.get("state") ?? "");
  const d1 = await service.completeOAuthLogin(s1.requestId, cb1.toString());
  expect(d1.status).toBe("authenticated");

  // Revoke the dynamically registered client server-side -> refresh fails with invalid_client and clears DCR clientInfo
  revokedClientId = activeClientId;
  await expect(service.listToolsForScope("manager", "dcr-recover", { refresh: true })).rejects.toThrow(/expired|Sign in again/i);
  expect(oauthStore.get(created.id)?.refreshRejected).toBe(true);
  expect(oauthStore.get(created.id)?.clientInfo).toBeNull();

  // Reconnect performs a fresh DCR registration and succeeds cleanly
  const s2 = await service.startOAuthLogin(created.id, { openBrowser: false });
  expect(registerCount).toBe(2);
  expect(new URL(s2.url).searchParams.get("client_id")).toBe("dcr_client_v2");
  const cb2 = new URL(s2.redirectUri);
  cb2.searchParams.set("code", "c2");
  cb2.searchParams.set("state", new URL(s2.url).searchParams.get("state") ?? "");
  const d2 = await service.completeOAuthLogin(s2.requestId, cb2.toString());
  expect(d2.status).toBe("authenticated");
});

test("OAuth 2.1 reconnect tears down old stateful session with old account token and redacts reused confidential DCR client_secret", async () => {
  const origin = "https://dcr-conf.local.test";
  const DCR_SECRET = "dcr_confidential_secret_8888";
  let accountSeq = 0;
  let deleteHeaders: Array<{ session: string; auth: string }> = [];
  let failTokenWithEcho = false;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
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
        token_endpoint_auth_methods_supported: ["client_secret_post"]
      });
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const body = (await req.json()) as { redirect_uris?: string[] };
      return Response.json(
        {
          client_id: "conf_dcr_client",
          client_secret: DCR_SECRET,
          redirect_uris: body.redirect_uris ?? [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "client_secret_post"
        },
        { status: 201 }
      );
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      if (failTokenWithEcho) {
        return Response.json(
          { error: "invalid_grant", error_description: `rejected secret=${form.get("client_secret") ?? ""}` },
          { status: 400 }
        );
      }
      accountSeq += 1;
      return Response.json({
        access_token: `acct_${accountSeq}_tok`,
        refresh_token: `acct_${accountSeq}_rt`,
        token_type: "Bearer",
        expires_in: 3600
      });
    }
    if (url.pathname === "/mcp") {
      const authHeader = req.headers.get("authorization") ?? "";
      const sessionId = req.headers.get("mcp-session-id") ?? "";
      if (req.method === "DELETE") {
        deleteHeaders.push({ session: sessionId, auth: authHeader });
        // Reject mismatched account/session pairings with 401
        if (sessionId === "sess-acct-1" && authHeader !== "Bearer acct_1_tok") {
          return new Response("Unauthorized session owner", { status: 401 });
        }
        return new Response(null, { status: 204 });
      }
      const rawBody = await req.clone().text();
      const parsed = rawBody ? (JSON.parse(rawBody) as { method?: string; id?: number }) : {};
      const acct = authHeader === "Bearer acct_2_tok" ? "sess-acct-2" : "sess-acct-1";
      if (parsed.method === "notifications/initialized") {
        return new Response(null, { status: 202, headers: { "mcp-session-id": acct } });
      }
      if (parsed.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: parsed.id, result: { tools: [] } }, { headers: { "mcp-session-id": acct } });
      }
      return Response.json(
        { jsonrpc: "2.0", id: parsed.id ?? 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "c", version: "1" } } },
        { headers: { "mcp-session-id": acct } }
      );
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const { service } = setupOAuthService(mockFetch);
  const created = service.create({
    name: "conf-dcr",
    transport: "http",
    url: `${origin}/mcp`,
    auth: { type: "oauth" }
  });

  // Account 1 signs in and opens stateful session sess-acct-1
  const s1 = await service.startOAuthLogin(created.id, { openBrowser: false });
  const cb1 = new URL(s1.redirectUri);
  cb1.searchParams.set("code", "c1");
  cb1.searchParams.set("state", new URL(s1.url).searchParams.get("state") ?? "");
  const d1 = await service.completeOAuthLogin(s1.requestId, cb1.toString());
  expect(d1.status).toBe("authenticated");

  // Reconnect as Account 2 -> old sess-acct-1 must be deleted using acct_1_tok, and Account 2 stays authenticated
  const s2 = await service.startOAuthLogin(created.id, { openBrowser: false });
  const cb2 = new URL(s2.redirectUri);
  cb2.searchParams.set("code", "c2");
  cb2.searchParams.set("state", new URL(s2.url).searchParams.get("state") ?? "");
  const d2 = await service.completeOAuthLogin(s2.requestId, cb2.toString());
  expect(d2.status).toBe("authenticated");
  expect(deleteHeaders).toContainEqual({ session: "sess-acct-1", auth: "Bearer acct_1_tok" });
  expect(service.list().find((s) => s.id === created.id)?.oauth?.status).toBe("authenticated");

  // Reconnect again reusing the saved confidential DCR client, with token endpoint echoing client_secret -> MUST be redacted
  failTokenWithEcho = true;
  const s3 = await service.startOAuthLogin(created.id, { openBrowser: false });
  const cb3 = new URL(s3.redirectUri);
  cb3.searchParams.set("code", "c3");
  cb3.searchParams.set("state", new URL(s3.url).searchParams.get("state") ?? "");
  const d3 = await service.completeOAuthLogin(s3.requestId, cb3.toString());
  expect(d3.status).toBe("failed");
  if (d3.status === "failed") {
    expect(d3.error).toContain("[REDACTED]");
    expect(d3.error).not.toContain(DCR_SECRET);
  }
});

test("OAuth 2.1 rejects non-HTTP(S) authorization_endpoint schemes before invoking the system opener", async () => {
  const origin = "https://bad-scheme-mcp.local.test";
  let openedUrls: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    }
    if (url.pathname.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: origin,
        authorization_endpoint: "custom-app://evil/launch",
        token_endpoint: `${origin}/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"]
      });
    }
    return new Response("Unauthorized", { status: 401 });
  }) as typeof fetch;

  const env = freshStoresEnv("md-mcp-oauth-scheme-");
  const store = new McpStore(env.store.db);
  const oauth = new McpOAuthManager(store, new McpOAuthStore(env.store.db), {
    fetch: mockFetch,
    opener: {
      openUrl: async (url) => {
        openedUrls.push(url);
        return true;
      }
    }
  });
  const service = new McpService(store, new McpClientManager({ oauthManager: oauth, fetch: mockFetch }), oauth);
  disposables.push(() => service.dispose());

  const created = service.create({
    name: "bad-scheme",
    transport: "http",
    url: `${origin}/mcp`,
    auth: { type: "oauth", oauthClientId: "cid-1" }
  });

  await expect(service.startOAuthLogin(created.id, { openBrowser: true })).rejects.toThrow(/Only http:\/\/ and https:\/\/ URLs are allowed/i);
  expect(openedUrls).toEqual([]);
});

import { expect, test } from "bun:test";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { McpRefusal, McpStore } from "../src/server/modules/mcp/mcp-store.js";
import {
  extractSecretRefs,
  isSensitiveMcpKey,
  parseMcpServersImportJson,
  sanitizeMcpKeyValueMap
} from "../src/shared/mcp.js";

function setup() {
  const env = freshStoresEnv("md-mcp-store-");
  const store = new McpStore(env.store.db);
  return { env, store };
}

test("McpStore CRUD, NFC case-insensitive uniqueness, and connectionChanged detection", () => {
  const { store } = setup();

  const created = store.create({
    name: "GitHub",
    transport: "stdio",
    description: "GitHub tools",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: { GITHUB_TOKEN: "ghp_secret_raw_token_1234", LOG_LEVEL: "info" },
    scopes: ["personal", "manager"]
  });

  expect(created.id).toMatch(/^mcp_/);
  expect(created.name).toBe("GitHub");
  expect(created.enabled).toBe(true);
  expect(created.transport).toBe("stdio");
  expect(created.config.scopes).toEqual(["personal", "manager"]);

  // Case-insensitive lookup and duplicate rejection
  expect(store.getByName("github")?.id).toBe(created.id);
  let dupErr: unknown;
  try {
    store.create({ name: "github", transport: "http", url: "https://example.com/mcp" });
  } catch (err) {
    dupErr = err;
  }
  expect(dupErr).toBeInstanceOf(McpRefusal);
  expect((dupErr as McpRefusal).status).toBe(409);

  // Updating metadata/scopes/disabledTools does NOT mark connectionChanged
  const metaUpdate = store.update(created.id, {
    description: "Updated desc",
    disabledTools: ["delete_repo"],
    scopes: ["personal"]
  });
  expect(metaUpdate.connectionChanged).toBe(false);
  expect(metaUpdate.server.config.disabledTools).toEqual(["delete_repo"]);
  expect(metaUpdate.server.config.scopes).toEqual(["personal"]);

  // Preserving sensitive env value with keepExisting keeps raw token intact
  const keepUpdate = store.update(created.id, {
    env: [
      { key: "GITHUB_TOKEN", keepExisting: true },
      { key: "LOG_LEVEL", value: "debug" }
    ]
  });
  expect(keepUpdate.connectionChanged).toBe(true);
  expect(keepUpdate.server.config.env).toEqual({
    GITHUB_TOKEN: "ghp_secret_raw_token_1234",
    LOG_LEVEL: "debug"
  });

  // Record probe result
  const probed = store.recordProbeResult(created.id, {
    tools: [{ name: "search_issues", description: "Search issues", inputSchema: { type: "object" } }],
    lastCheckedAt: "2026-01-01T00:00:00.000Z",
    lastError: null
  });
  expect(probed?.cachedTools).toHaveLength(1);
  expect(probed?.lastCheckedAt).toBe("2026-01-01T00:00:00.000Z");

  // Changing connection settings invalidates cached tools, lastCheckedAt, and lastError
  const endpointChanged = store.update(created.id, {
    command: "uvx",
    args: ["mcp-server-github"]
  });
  expect(endpointChanged.connectionChanged).toBe(true);
  expect(endpointChanged.server.cachedTools).toEqual([]);
  expect(endpointChanged.server.lastCheckedAt).toBeNull();
  expect(endpointChanged.server.lastError).toBeNull();

  // Failed initial probe records lastError without stamping lastCheckedAt
  const failedProbe = store.recordProbeResult(created.id, {
    lastCheckedAt: "2026-01-02T00:00:00.000Z",
    lastError: "spawn ENOENT"
  });
  expect(failedProbe?.lastCheckedAt).toBeNull();
  expect(failedProbe?.lastError).toBe("spawn ENOENT");

  // Same-millisecond config updates still bump configRevision and reject stale probe writes
  const beforeEndpointChange = store.getById(created.id)!;
  const updatedEndpoint = store.update(created.id, {
    command: "bun",
    args: ["run", "new-server.ts"]
  }).server;
  expect(updatedEndpoint.configRevision).toBe(beforeEndpointChange.configRevision + 1);
  const ignoredStaleProbe = store.recordProbeResult(created.id, {
    tools: [{ name: "stale_tool", description: "From old endpoint", inputSchema: { type: "object" } }],
    lastCheckedAt: "2026-01-03T00:00:00.000Z",
    lastError: null,
    expectedConfigRevision: beforeEndpointChange.configRevision
  });
  expect(ignoredStaleProbe?.cachedTools).toEqual([]);
  expect(ignoredStaleProbe?.lastCheckedAt).toBeNull();
  expect(ignoredStaleProbe?.lastError).toBeNull();

  // Delete
  store.remove(created.id);
  expect(store.list()).toEqual([]);
  expect(() => store.remove(created.id)).toThrow(McpRefusal);
});

test("sensitive key masking hides raw secrets while keeping {{secret:name}} references readable", () => {
  expect(isSensitiveMcpKey("Authorization")).toBe(true);
  expect(isSensitiveMcpKey("X-API-Key")).toBe(true);
  expect(isSensitiveMcpKey("GITHUB_TOKEN")).toBe(true);
  expect(isSensitiveMcpKey("LOG_LEVEL")).toBe(false);

  const sanitized = sanitizeMcpKeyValueMap({
    Authorization: "Bearer super-secret-value",
    "X-API-Key": "{{secret:docs_api_key}}",
    Cookie: "sessionid=inline-cred; csrf={{secret:csrf_tok}}",
    "X-Custom-Header": "plain-value"
  });

  expect(sanitized).toEqual([
    { key: "Authorization", value: "", sensitive: true, configured: true, hasSecretRef: false },
    { key: "X-API-Key", value: "{{secret:docs_api_key}}", sensitive: false, configured: true, hasSecretRef: true },
    { key: "Cookie", value: "", sensitive: true, configured: true, hasSecretRef: true },
    { key: "X-Custom-Header", value: "plain-value", sensitive: false, configured: true, hasSecretRef: false }
  ]);
  expect(JSON.stringify(sanitized)).not.toContain("super-secret-value");
  expect(JSON.stringify(sanitized)).not.toContain("inline-cred");
  expect(extractSecretRefs("Bearer {{secret:one}} and {{secret:two}}")).toEqual(["one", "two"]);
});

test("parseMcpServersImportJson parses stdio & Streamable HTTP and rejects legacy SSE", () => {
  const parsed = parseMcpServersImportJson(JSON.stringify({
    mcpServers: {
      fs: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        env: { NODE_ENV: "production" }
      },
      remote: {
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer {{secret:remote_key}}" }
      }
    }
  }));

  expect(parsed.entries).toHaveLength(2);
  expect(parsed.entries[0]).toMatchObject({
    name: "fs",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
  });
  expect(parsed.entries[1]).toMatchObject({
    name: "remote",
    transport: "http",
    url: "https://mcp.example.com/mcp"
  });

  // Explicitly rejects legacy SSE transport with actionable guidance
  expect(() =>
    parseMcpServersImportJson(JSON.stringify({
      mcpServers: {
        legacy: { type: "sse", url: "https://legacy.example.com/sse" }
      }
    }))
  ).toThrow(/SSE.*not supported.*mcp-remote/i);

  // Transactional createMany rolls back all entries if one conflicts
  const { store } = setup();
  store.create({ name: "remote", transport: "http", url: "https://existing.example.com/mcp" });
  expect(() => store.createMany(parsed.entries)).toThrow(McpRefusal);
  expect(store.list().map((s) => s.name)).toEqual(["remote"]);
});

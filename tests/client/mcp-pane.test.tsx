import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { McpPane } from "@/routes/settings/McpPane";
import { useConfirmStore } from "@/components/confirm-action";
import { api } from "@/lib/api-paths";
import type { McpServerDto } from "@shared/mcp";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settleUntil, typeInto } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
});

const sampleServer = (overrides: Partial<McpServerDto> = {}): McpServerDto => ({
  id: "mcp_demo1",
  name: "github",
  enabled: true,
  transport: "http",
  description: "GitHub API tools",
  url: "https://mcp.example.com/mcp",
  env: [],
  headers: [
    { key: "Authorization", value: "", sensitive: true, configured: true, hasSecretRef: false }
  ],
  proxy: "",
  auth: { type: "headers" },
  scopes: ["personal", "manager", "worker"],
  disabledTools: [],
  timeoutMs: 60_000,
  status: "connected",
  cachedTools: [
    { name: "search_issues", description: "Search repository issues" },
    { name: "delete_repo", description: "Delete a repository" }
  ],
  lastCheckedAt: "2026-01-12T14:00:00.000Z",
  lastError: null,
  sortOrder: 0,
  createdAt: "2026-01-12T13:00:00.000Z",
  updatedAt: "2026-01-12T14:00:00.000Z",
  ...overrides
});

const buttonNamed = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => (b.textContent?.trim() || b.getAttribute("aria-label")) === label
  )!;

test("McpPane lists servers, expands tools, toggles a tool off, tests connection, and deletes after confirm", async () => {
  let state: McpServerDto[] = [sampleServer()];
  const calls = mockFetch((call) => {
    if (call.method === "GET" && call.url === api.settingsMcp) {
      return jsonResponse({ servers: state });
    }
    if (call.method === "PATCH" && call.url === api.settingsMcpServer("mcp_demo1")) {
      const body = JSON.parse(String(call.init?.body ?? "{}")) as Partial<McpServerDto>;
      state = state.map((s) => (s.id === "mcp_demo1" ? { ...s, ...body } : s));
      return jsonResponse({ server: state[0], servers: state });
    }
    if (call.method === "POST" && call.url === api.settingsMcpTest("mcp_demo1")) {
      return jsonResponse({ ok: true, server: state[0], toolCount: 2, latencyMs: 42 });
    }
    if (call.method === "DELETE" && call.url === api.settingsMcpServer("mcp_demo1")) {
      state = [];
      return jsonResponse({ ok: true, servers: state });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelector('[data-slot="mcp-row"]') !== null, "server list");
  expect(host.querySelector('[data-slot="mcp-server-name"]')?.textContent).toBe("github");
  expect(host.textContent).toContain("2 / 2 tools");

  // Expand tools and toggle delete_repo off
  act(() => buttonNamed(host, "Toggle tools for github").click());
  await settleUntil(() => host.querySelector('[data-slot="mcp-tools-list"]') !== null, "tools list");
  expect(host.querySelectorAll('[data-slot="mcp-tool-item"]')).toHaveLength(2);
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Toggle tool delete_repo"]')!.click());
  await settleUntil(() => host.textContent?.includes("1 / 2 tools") ?? false, "disabled tool count");

  // Test server
  act(() => buttonNamed(host, "Test github").click());
  await settleUntil(
    () =>
      calls.some((c) => c.method === "POST" && c.url === api.settingsMcpTest("mcp_demo1")) &&
      !buttonNamed(host, "Delete github").disabled,
    "test call completed and row unlocked"
  );

  // Delete server with confirmation
  act(() => buttonNamed(host, "Delete github").click());
  await settleUntil(() => useConfirmStore.getState().pending !== null, "confirm dialog");
  act(() => useConfirmStore.getState().resolve(true));
  await settleUntil(() => host.querySelector('[data-slot="mcp-empty"]') !== null, "empty state");
});

test("McpPane supports pasting mcpServers JSON import and adding a new stdio server", async () => {
  let state: McpServerDto[] = [];
  const calls = mockFetch((call) => {
    if (call.method === "GET") return jsonResponse({ servers: state });
    if (call.method === "POST" && call.url === api.settingsMcp) {
      const body = JSON.parse(String(call.init?.body ?? "{}")) as { importJson?: string; name?: string };
      if (body.importJson) {
        const imported = sampleServer({ id: "mcp_imp1", name: "imported-docs" });
        state = [imported];
        return jsonResponse({ imported: [imported], servers: state });
      }
      const created = sampleServer({ id: "mcp_new1", name: body.name ?? "local", transport: "stdio", command: "npx" });
      state = [...state, created];
      return jsonResponse({ server: created, servers: state });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelector('[data-slot="mcp-empty"]') !== null, "empty state");

  // Import JSON
  act(() => buttonNamed(host, "Import JSON").click());
  const textarea = host.querySelector<HTMLTextAreaElement>('[data-slot="mcp-import-json"]')!;
  await typeInto(textarea, '{"mcpServers":{"imported-docs":{"url":"https://mcp.example.com/mcp"}}}');
  act(() => buttonNamed(host.querySelector('[data-slot="mcp-import"]')!, "Import").click());
  await settleUntil(() => host.querySelectorAll('[data-slot="mcp-row"]').length === 1, "imported row");
  expect(host.textContent).toContain("imported-docs");

  // Add stdio server
  act(() => buttonNamed(host, "Add server").click());
  const form = host.querySelector<HTMLElement>('[data-slot="mcp-form"]')!;
  const inputs = [...form.querySelectorAll<HTMLInputElement>("input")];
  await typeInto(inputs[0]!, "fs");
  await typeInto(inputs[2]!, "npx");
  act(() => buttonNamed(form, "Add server").click());
  await settleUntil(() => host.querySelectorAll('[data-slot="mcp-row"]').length === 2, "created row");
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
});

test("McpPane preserves multiline, empty, and whitespace-padded stdio arguments verbatim when editing and locks row controls while editing", async () => {
  const originalArgs = ["-c", "print(1)\nprint(2)", "  keep  ", ""];
  let state: McpServerDto[] = [
    sampleServer({
      id: "mcp_py1",
      name: "py-runner",
      transport: "stdio",
      command: "python3",
      args: originalArgs,
      url: undefined
    })
  ];
  let savedPatch: Record<string, unknown> | null = null;

  mockFetch((call) => {
    if (call.method === "GET") return jsonResponse({ servers: state });
    if (call.method === "PATCH") {
      savedPatch = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
      state = state.map((s) => (s.id === "mcp_py1" ? { ...s, description: String(savedPatch?.description ?? s.description) } : s));
      return jsonResponse({ server: state[0], servers: state });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelector('[data-slot="mcp-row"]') !== null, "server list");
  act(() => buttonNamed(host, "Edit py-runner").click());

  // Row controls stay locked while editing so toggles/tests cannot race with form saves
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Enable py-runner"]')?.disabled).toBe(true);
  expect(buttonNamed(host, "Test py-runner").disabled).toBe(true);
  expect(buttonNamed(host, "Delete py-runner").disabled).toBe(true);

  const form = host.querySelector<HTMLElement>('[data-slot="mcp-form"]')!;
  const descInput = [...form.querySelectorAll<HTMLInputElement>("input")][1]!;
  await typeInto(descInput, "Updated python runner");
  act(() => buttonNamed(form, "Save changes").click());
  await settleUntil(() => savedPatch !== null, "saved patch");
  expect((savedPatch as { args?: string[] } | null)?.args).toEqual(originalArgs);
  await settleUntil(() => host.querySelector<HTMLButtonElement>('button[aria-label="Enable py-runner"]')?.disabled === false, "row unlocked after save");
});

test("McpPane locks a server row while a mutation is in flight without blocking other servers", async () => {
  let state: McpServerDto[] = [
    sampleServer({ id: "mcp_a", name: "alpha" }),
    sampleServer({ id: "mcp_b", name: "beta" })
  ];
  const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let releaseAlphaPatch!: () => void;

  mockFetch((call) => {
    if (call.method === "GET") return jsonResponse({ servers: state });
    if (call.method === "PATCH") {
      const body = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
      patchCalls.push({ url: call.url, body });
      const targetId = call.url.endsWith("mcp_a") ? "mcp_a" : "mcp_b";
      const apply = () => {
        state = state.map((s) => (s.id === targetId ? { ...s, ...body } : s));
        return jsonResponse({ server: state.find((s) => s.id === targetId), servers: state });
      };
      if (targetId === "mcp_a") {
        return new Promise((resolve) => {
          releaseAlphaPatch = () => resolve(apply());
        });
      }
      return apply();
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelectorAll('[data-slot="mcp-row"]').length === 2, "two rows");

  // Expand alpha and trigger a slow tool toggle
  act(() => buttonNamed(host, "Toggle tools for alpha").click());
  await settleUntil(() => host.querySelector('[data-slot="mcp-tools-list"]') !== null, "alpha tools");
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Toggle tool search_issues"]')!.click());

  await settleUntil(() => patchCalls.length === 1, "alpha patch started");
  // Alpha controls are locked while its PATCH is in flight, preventing overlapping mutations
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Toggle tool delete_repo"]')?.disabled).toBe(true);
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Enable alpha"]')?.disabled).toBe(true);
  expect(buttonNamed(host, "Test alpha").disabled).toBe(true);

  // Beta remains interactive and updating beta does not touch alpha
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Enable beta"]')?.disabled).toBe(false);
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Enable beta"]')!.click());
  await settleUntil(() => patchCalls.length === 2, "beta patch completed");

  // Releasing alpha unlocks alpha and keeps beta's completed update intact
  releaseAlphaPatch();
  await settleUntil(() => host.querySelector<HTMLButtonElement>('button[aria-label="Enable alpha"]')?.disabled === false, "alpha unlocked");
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Enable beta"]')?.getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).toContain("1 / 2 tools");
});

test("McpPane delayed Add response merges only the created server and does not resurrect a concurrently deleted server", async () => {
  const existing = sampleServer({ id: "mcp_old", name: "old-server" });
  const created = sampleServer({ id: "mcp_new", name: "new-server", transport: "stdio", command: "npx", url: undefined });
  let releaseAdd!: () => void;
  let addStarted = false;

  mockFetch((call) => {
    if (call.method === "GET") return jsonResponse({ servers: [existing] });
    if (call.method === "POST" && call.url === api.settingsMcp) {
      addStarted = true;
      // Simulate a stale full-list snapshot captured before old-server was deleted
      return new Promise((resolve) => {
        releaseAdd = () => resolve(jsonResponse({ server: created, servers: [existing, created] }, 201));
      });
    }
    if (call.method === "DELETE" && call.url === api.settingsMcpServer("mcp_old")) {
      return jsonResponse({ servers: [] });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelectorAll('[data-slot="mcp-row"]').length === 1, "initial row");

  // Start adding new-server (request stays in flight)
  act(() => buttonNamed(host, "Add server").click());
  const form = host.querySelector<HTMLElement>('[data-slot="mcp-form"]')!;
  const inputs = [...form.querySelectorAll<HTMLInputElement>("input")];
  await typeInto(inputs[0]!, "new-server");
  await typeInto(inputs[2]!, "npx");
  act(() => buttonNamed(form, "Add server").click());
  await settleUntil(() => addStarted, "add request in flight");

  // Delete old-server while Add is still in flight
  act(() => buttonNamed(host, "Delete old-server").click());
  await settleUntil(() => useConfirmStore.getState().pending !== null, "confirm delete");
  act(() => useConfirmStore.getState().resolve(true));
  await settleUntil(() => host.querySelectorAll('[data-slot="mcp-row"]').length === 0, "old-server deleted");

  // Now resolve Add with the stale snapshot that still contained old-server
  releaseAdd();
  await settleUntil(() => host.querySelectorAll('[data-slot="mcp-row"]').length === 1, "new-server added");
  const names = [...host.querySelectorAll('[data-slot="mcp-server-name"]')].map((el) => el.textContent);
  expect(names).toEqual(["new-server"]);
});

test("McpPane keeps a server row locked while an edit save is in flight even if the user switches to Add server", async () => {
  const initial = sampleServer({ id: "mcp_edit1", name: "alpha", description: "before" });
  let releaseEdit!: () => void;
  let editStarted = false;
  let patchCount = 0;

  mockFetch((call) => {
    if (call.method === "GET") return jsonResponse({ servers: [initial] });
    if (call.method === "PATCH" && call.url === api.settingsMcpServer("mcp_edit1")) {
      patchCount += 1;
      editStarted = true;
      const body = JSON.parse(String(call.init?.body ?? "{}")) as Partial<McpServerDto>;
      return new Promise((resolve) => {
        releaseEdit = () =>
          resolve(jsonResponse({ server: { ...initial, ...body }, servers: [{ ...initial, ...body }] }));
      });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelectorAll('[data-slot="mcp-row"]').length === 1, "initial row");

  act(() => buttonNamed(host, "Edit alpha").click());
  const form = host.querySelector<HTMLElement>('[data-slot="mcp-form"]')!;
  const descInput = [...form.querySelectorAll<HTMLInputElement>("input")][1]!;
  await typeInto(descInput, "after");
  act(() => buttonNamed(form, "Save changes").click());
  await settleUntil(() => editStarted, "edit PATCH started");

  // Unmount the edit form by opening Add server while PATCH is still pending
  act(() => buttonNamed(host, "Add server").click());
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Enable alpha"]')?.disabled).toBe(true);
  expect(buttonNamed(host, "Test alpha").disabled).toBe(true);
  expect(buttonNamed(host, "Edit alpha").disabled).toBe(true);
  expect(buttonNamed(host, "Delete alpha").disabled).toBe(true);

  // Attempting to click Enable while locked does not send a second PATCH
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Enable alpha"]')!.click());
  expect(patchCount).toBe(1);

  // Releasing the edit save unlocks alpha, applies the update, and preserves the open Add form
  releaseEdit();
  await settleUntil(() => host.querySelector<HTMLButtonElement>('button[aria-label="Enable alpha"]')?.disabled === false, "alpha unlocked");
  expect(host.textContent).toContain("after");
  expect(host.querySelector('[data-slot="mcp-form"]')).not.toBeNull();
});

test("McpPane supports adding an OAuth 2.1 HTTP server, browser sign-in with manual callback paste, and sign-out", async () => {
  let state: McpServerDto[] = [];
  let createdPayload: Record<string, unknown> | null = null;

  mockFetch((call) => {
    if (call.method === "GET" && call.url === api.settingsMcp) {
      return jsonResponse({ servers: state });
    }
    if (call.method === "POST" && call.url === api.settingsMcp) {
      createdPayload = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
      const created = sampleServer({
        id: "mcp_oauth1",
        name: "linear",
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        auth: { type: "oauth" },
        oauth: {
          status: "unauthenticated",
          hasRefreshToken: false,
          expiresAt: null,
          scopes: [],
          issuer: null,
          clientSecretConfigured: false,
          clientSecretRef: "",
          lastError: null
        },
        cachedTools: [],
        lastCheckedAt: null
      });
      state = [created];
      return jsonResponse({ server: created, servers: state }, 201);
    }
    if (call.method === "POST" && call.url === api.settingsMcpOAuthStart("mcp_oauth1")) {
      return jsonResponse({
        status: "pending",
        requestId: "req_oauth_1",
        serverId: "mcp_oauth1",
        url: "https://auth.linear.app/authorize?state=abc",
        redirectUri: "http://127.0.0.1:54321/oauth/callback",
        opened: true
      });
    }
    if (call.method === "GET" && call.url === api.settingsMcpOAuthStatus("req_oauth_1")) {
      return jsonResponse({ status: "pending", serverId: "mcp_oauth1", startedAt: "2026-01-12T14:00:00.000Z" });
    }
    if (call.method === "POST" && call.url === api.settingsMcpOAuthComplete) {
      const body = JSON.parse(String(call.init?.body ?? "{}")) as { callbackUrl: string };
      if (!body.callbackUrl.includes("code=ok")) {
        return jsonResponse({ error: "That callback URL does not match this sign-in attempt." }, 400);
      }
      state = [
        {
          ...state[0]!,
          status: "connected",
          cachedTools: [{ name: "list_issues", description: "List issues" }],
          lastCheckedAt: "2026-01-12T14:01:00.000Z",
          oauth: {
            status: "authenticated",
            hasRefreshToken: true,
            expiresAt: "2026-01-12T15:01:00.000Z",
            scopes: ["read"],
            issuer: "https://auth.linear.app",
            clientSecretConfigured: false,
            clientSecretRef: "",
            lastError: null
          }
        }
      ];
      return jsonResponse({ status: "authenticated", serverId: "mcp_oauth1", server: state[0] });
    }
    if (call.method === "POST" && call.url === api.settingsMcpOAuthLogout("mcp_oauth1")) {
      state = [
        {
          ...state[0]!,
          status: "idle",
          oauth: {
            status: "unauthenticated",
            hasRefreshToken: false,
            expiresAt: null,
            scopes: [],
            issuer: null,
            clientSecretConfigured: false,
            clientSecretRef: "",
            lastError: null
          }
        }
      ];
      return jsonResponse({ server: state[0], servers: state });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelector('[data-slot="mcp-empty"]') !== null, "empty state");

  // Add HTTP server with OAuth 2.1 selected
  act(() => buttonNamed(host, "Add server").click());
  const form = host.querySelector<HTMLElement>('[data-slot="mcp-form"]')!;
  act(() => form.querySelector<HTMLButtonElement>('[data-slot="mcp-transport-http"]')!.click());
  act(() => form.querySelector<HTMLButtonElement>('[data-slot="mcp-auth-oauth"]')!.click());
  const inputs = [...form.querySelectorAll<HTMLInputElement>("input")];
  await typeInto(inputs[0]!, "linear");
  await typeInto(inputs[2]!, "https://mcp.linear.app/mcp");
  act(() => buttonNamed(form, "Add server").click());
  await settleUntil(() => host.querySelector('[data-slot="mcp-row"]') !== null, "oauth row added");
  expect((createdPayload as { auth?: { type: string } } | null)?.auth).toEqual({ type: "oauth" });
  expect(host.querySelector('[data-slot="mcp-oauth-badge"]')?.textContent).toBe("OAuth · Sign in required");

  // Click Sign in -> renders inline OAuth panel and locks row controls
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Sign in linear"]')!.click());
  await settleUntil(() => host.querySelector('[data-slot="mcp-oauth-panel"]') !== null, "oauth login panel");
  expect(buttonNamed(host, "Delete linear").disabled).toBe(true);
  expect(buttonNamed(host, "Edit linear").disabled).toBe(true);

  // Bad callback paste shows inline alert without dismissing panel
  const cbInput = host.querySelector<HTMLInputElement>('input[aria-label="OAuth callback URL for linear"]')!;
  await typeInto(cbInput, "http://127.0.0.1:54321/oauth/callback?state=bad");
  act(() => buttonNamed(host.querySelector('[data-slot="mcp-oauth-panel"]')!, "Complete").click());
  await settleUntil(
    () => host.querySelector('[data-slot="mcp-oauth-panel"] [role="alert"]')?.textContent?.includes("does not match") ?? false,
    "invalid callback error"
  );

  // Valid callback completes sign-in and updates badge + tool count
  await typeInto(cbInput, "http://127.0.0.1:54321/oauth/callback?code=ok&state=abc");
  act(() => buttonNamed(host.querySelector('[data-slot="mcp-oauth-panel"]')!, "Complete").click());
  await settleUntil(() => host.querySelector('[data-slot="mcp-oauth-panel"]') === null, "oauth panel closed");
  expect(host.querySelector('[data-slot="mcp-oauth-badge"]')?.textContent).toBe("OAuth · Signed in");
  expect(host.textContent).toContain("1 / 1 tool");

  // Sign out confirms and reverts to Sign in required
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Sign out linear"]')!.click());
  await settleUntil(() => useConfirmStore.getState().pending !== null, "sign out confirm");
  act(() => useConfirmStore.getState().resolve(true));
  await settleUntil(
    () => host.querySelector('[data-slot="mcp-oauth-badge"]')?.textContent === "OAuth · Sign in required",
    "signed out badge"
  );
});

test("McpPane sends an explicit empty oauthClientId when clearing Client ID on edit", async () => {
  const preReg = sampleServer({
    id: "mcp_prereg",
    name: "corp",
    transport: "http",
    url: "https://mcp.corp.example/mcp",
    auth: { type: "oauth", oauthClientId: "old-client-id" },
    oauth: {
      status: "unauthenticated",
      hasRefreshToken: false,
      expiresAt: null,
      scopes: [],
      issuer: null,
      clientSecretConfigured: false,
      clientSecretRef: "",
      lastError: null
    }
  });
  let savedPatch: Record<string, unknown> | null = null;

  mockFetch((call) => {
    if (call.method === "GET") return jsonResponse({ servers: [preReg] });
    if (call.method === "PATCH") {
      savedPatch = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
      return jsonResponse({
        server: { ...preReg, auth: { type: "oauth" } },
        servers: [{ ...preReg, auth: { type: "oauth" } }]
      });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelector('[data-slot="mcp-row"]') !== null, "row");
  act(() => buttonNamed(host, "Edit corp").click());
  const form = host.querySelector<HTMLElement>('[data-slot="mcp-form"]')!;
  const clientIdInput = [...form.querySelectorAll<HTMLInputElement>("input")].find(
    (input) => input.value === "old-client-id"
  )!;
  await typeInto(clientIdInput, "");
  act(() => buttonNamed(form, "Save changes").click());
  await settleUntil(
    () => savedPatch !== null && host.querySelector('[data-slot="mcp-form"]') === null,
    "patch sent and edit form closed"
  );
  expect((savedPatch as { auth?: { type: string; oauthClientId?: string } } | null)?.auth).toEqual({
    type: "oauth",
    oauthClientId: ""
  });
});

test("McpPane ignores out-of-order OAuth start responses and cancels superseded backend attempts", async () => {
  const oauthMeta = {
    status: "unauthenticated" as const,
    hasRefreshToken: false,
    expiresAt: null,
    scopes: [],
    issuer: null,
    clientSecretConfigured: false,
    clientSecretRef: "",
    lastError: null
  };
  const srvA = sampleServer({ id: "mcp_oa", name: "alpha-oauth", auth: { type: "oauth" }, oauth: oauthMeta });
  const srvB = sampleServer({ id: "mcp_ob", name: "beta-oauth", auth: { type: "oauth" }, oauth: oauthMeta });
  let releaseA!: () => void;
  let startedA = false;
  const cancelledIds: string[] = [];

  mockFetch((call) => {
    if (call.method === "GET" && call.url === api.settingsMcp) {
      return jsonResponse({ servers: [srvA, srvB] });
    }
    if (call.method === "POST" && call.url === api.settingsMcpOAuthStart("mcp_oa")) {
      startedA = true;
      return new Promise((resolve) => {
        releaseA = () =>
          resolve(
            jsonResponse({
              status: "pending",
              requestId: "req_a",
              serverId: "mcp_oa",
              url: "https://auth.a.test/authorize",
              redirectUri: "http://127.0.0.1:41001/oauth/callback",
              opened: true
            })
          );
      });
    }
    if (call.method === "POST" && call.url === api.settingsMcpOAuthStart("mcp_ob")) {
      return jsonResponse({
        status: "pending",
        requestId: "req_b",
        serverId: "mcp_ob",
        url: "https://auth.b.test/authorize",
        redirectUri: "http://127.0.0.1:41002/oauth/callback",
        opened: true
      });
    }
    if (call.method === "POST" && call.url === api.settingsMcpOAuthCancel) {
      const body = JSON.parse(String(call.init?.body ?? "{}")) as { requestId: string };
      cancelledIds.push(body.requestId);
      return jsonResponse({ cancelled: true });
    }
    if (call.method === "GET" && call.url.startsWith("/api/settings/mcp/oauth/status")) {
      return jsonResponse({ status: "pending", serverId: "mcp_ob", startedAt: "2026-01-12T14:00:00.000Z" });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelectorAll('[data-slot="mcp-row"]').length === 2, "two oauth rows");

  // Start slow OAuth for A, then start fast OAuth for B before A responds
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Sign in alpha-oauth"]')!.click());
  await settleUntil(() => startedA, "alpha start in flight");

  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Sign in beta-oauth"]')!.click());
  await settleUntil(
    () => host.querySelector('input[aria-label="OAuth callback URL for beta-oauth"]') !== null,
    "beta oauth panel visible"
  );

  // Now resolve stale A response: B's panel must stay intact and req_a must be cancelled on the server
  releaseA();
  await settleUntil(() => cancelledIds.includes("req_a"), "stale req_a cancelled");
  expect(host.querySelector('input[aria-label="OAuth callback URL for beta-oauth"]') !== null).toBe(true);
  expect(host.querySelector('input[aria-label="OAuth callback URL for alpha-oauth"]') === null).toBe(true);
  expect(cancelledIds).toEqual(["req_a"]);
});

test("McpPane refreshes mounted server list when mandate:mcp-servers-changed fires", async () => {
  let state: McpServerDto[] = [];
  mockFetch((call) => {
    if (call.method === "GET" && call.url === api.settingsMcp) {
      return jsonResponse({ servers: state });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelector('[data-slot="mcp-empty"]') !== null, "initial empty state");

  // Simulate personal agent adding a server via settings tool -> SSE -> custom window event.
  state = [sampleServer({ id: "mcp_agent1", name: "deepwiki", url: "https://mcp.deepwiki.com/mcp" })];
  act(() => {
    window.dispatchEvent(new CustomEvent("mandate:mcp-servers-changed", { detail: { reason: "created", serverId: "mcp_agent1" } }));
  });
  await settleUntil(() => host.querySelector('[data-slot="mcp-server-name"]')?.textContent === "deepwiki", "refreshed server row");
});

test("McpPane does not let a delayed PATCH response overwrite a newer SSE refresh", async () => {
  const initial = sampleServer({ id: "mcp_race1", name: "old-name", enabled: true });
  const afterAgentRename = sampleServer({ id: "mcp_race1", name: "agent-renamed", enabled: false });
  let state: McpServerDto[] = [initial];
  let releasePatch!: () => void;
  let patchStarted = false;

  mockFetch((call) => {
    if (call.method === "GET" && call.url === api.settingsMcp) {
      return jsonResponse({ servers: state });
    }
    if (call.method === "PATCH" && call.url === api.settingsMcpServer("mcp_race1")) {
      patchStarted = true;
      // Delayed response carrying the pre-rename DTO from before the agent update.
      return new Promise((resolve) => {
        releasePatch = () => resolve(jsonResponse({ server: { ...initial, enabled: false }, servers: [{ ...initial, enabled: false }] }));
      });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host } = await mountAsync(<McpPane />);
  await settleUntil(() => host.querySelector('[data-slot="mcp-server-name"]')?.textContent === "old-name", "initial row");

  // Start toggling enabled on the UI; response is delayed.
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Enable old-name"]')!.click());
  await settleUntil(() => patchStarted, "patch started");

  // Meanwhile, agent renames the server and triggers an SSE refresh.
  state = [afterAgentRename];
  act(() => {
    window.dispatchEvent(new CustomEvent("mandate:mcp-servers-changed", { detail: { reason: "updated", serverId: "mcp_race1" } }));
  });
  await settleUntil(() => host.querySelector('[data-slot="mcp-server-name"]')?.textContent === "agent-renamed", "sse refresh rendered");

  // Now the delayed pre-rename PATCH response arrives; it must not regress the name back to "old-name".
  releasePatch();
  await settleUntil(() => host.querySelector<HTMLButtonElement>('button[aria-label="Enable agent-renamed"]')?.disabled === false, "row unlocked");
  expect(host.querySelector('[data-slot="mcp-server-name"]')?.textContent).toBe("agent-renamed");
});

test("McpPane does not let delayed import or OAuth completion overwrite newer SSE state", async () => {
  // 1. Delayed import response must not resurrect a server that an agent already deleted via SSE.
  const imported = sampleServer({ id: "mcp_imp_race", name: "imported" });
  const marker = sampleServer({ id: "mcp_marker", name: "marker" });
  let importState: McpServerDto[] = [];
  let releaseImport!: () => void;
  let importStarted = false;

  mockFetch((call) => {
    if (call.method === "GET" && call.url === api.settingsMcp) {
      return jsonResponse({ servers: importState });
    }
    if (call.method === "POST" && call.url === api.settingsMcp) {
      importStarted = true;
      return new Promise((resolve) => {
        releaseImport = () => resolve(jsonResponse({ imported: [imported], servers: [imported] }, 201));
      });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host: hostImport, unmount: unmountImport } = await mountAsync(<McpPane />);
  await settleUntil(() => hostImport.querySelector('[data-slot="mcp-empty"]') !== null, "empty state");
  act(() => buttonNamed(hostImport, "Import JSON").click());
  const textarea = hostImport.querySelector<HTMLTextAreaElement>('[data-slot="mcp-import-json"]')!;
  await typeInto(textarea, '{"mcpServers":{"imported":{"url":"https://mcp.example.com/mcp"}}}');
  act(() => buttonNamed(hostImport.querySelector('[data-slot="mcp-import"]')!, "Import").click());
  await settleUntil(() => importStarted, "import started");

  importState = [marker];
  act(() => {
    window.dispatchEvent(new CustomEvent("mandate:mcp-servers-changed", { detail: { reason: "deleted", serverId: imported.id } }));
  });
  await settleUntil(() => hostImport.querySelector('[data-slot="mcp-server-name"]')?.textContent === "marker", "fresh SSE list");

  releaseImport();
  await settleUntil(() => hostImport.querySelector('[data-slot="mcp-import"]') === null, "import panel closed");
  expect([...hostImport.querySelectorAll('[data-slot="mcp-server-name"]')].map((el) => el.textContent)).toEqual(["marker"]);
  unmountImport();

  // 2. Delayed OAuth completion must not revert a newer agent rename received over SSE.
  const oauthInitial = sampleServer({
    id: "mcp_oa_race",
    name: "old-name",
    auth: { type: "oauth" },
    oauth: {
      status: "unauthenticated",
      hasRefreshToken: false,
      expiresAt: null,
      scopes: [],
      issuer: null,
      clientSecretConfigured: false,
      clientSecretRef: "",
      lastError: null
    }
  });
  let oauthState: McpServerDto[] = [oauthInitial];
  let releaseComplete!: () => void;
  let completeStarted = false;

  mockFetch((call) => {
    if (call.method === "GET" && call.url === api.settingsMcp) {
      return jsonResponse({ servers: oauthState });
    }
    if (call.method === "POST" && call.url === api.settingsMcpOAuthStart(oauthInitial.id)) {
      return jsonResponse({
        status: "pending",
        requestId: "req_oa_race",
        serverId: oauthInitial.id,
        url: "https://auth.example.com/authorize",
        redirectUri: "http://127.0.0.1:41009/oauth/callback",
        opened: true
      });
    }
    if (call.method === "GET" && call.url === api.settingsMcpOAuthStatus("req_oa_race")) {
      return jsonResponse({ status: "pending", serverId: oauthInitial.id, startedAt: oauthInitial.createdAt });
    }
    if (call.method === "POST" && call.url === api.settingsMcpOAuthComplete) {
      completeStarted = true;
      return new Promise((resolve) => {
        releaseComplete = () =>
          resolve(
            jsonResponse({
              status: "authenticated",
              serverId: oauthInitial.id,
              server: { ...oauthInitial, oauth: { ...oauthInitial.oauth!, status: "authenticated" } }
            })
          );
      });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

  const { host: hostOAuth } = await mountAsync(<McpPane />);
  await settleUntil(() => hostOAuth.querySelector('[data-slot="mcp-server-name"]')?.textContent === "old-name", "oauth row");
  act(() => hostOAuth.querySelector<HTMLButtonElement>('button[aria-label="Sign in old-name"]')!.click());
  await settleUntil(() => hostOAuth.querySelector('[data-slot="mcp-oauth-panel"]') !== null, "oauth panel");

  const cbInput = hostOAuth.querySelector<HTMLInputElement>('input[aria-label="OAuth callback URL for old-name"]')!;
  await typeInto(cbInput, "http://127.0.0.1:41009/oauth/callback?code=ok&state=abc");
  act(() => buttonNamed(hostOAuth.querySelector('[data-slot="mcp-oauth-panel"]')!, "Complete").click());
  await settleUntil(() => completeStarted, "oauth complete started");

  oauthState = [{ ...oauthInitial, name: "new-name", oauth: { ...oauthInitial.oauth!, status: "authenticated" } }];
  act(() => {
    window.dispatchEvent(new CustomEvent("mandate:mcp-servers-changed", { detail: { reason: "updated", serverId: oauthInitial.id } }));
  });
  await settleUntil(() => hostOAuth.querySelector('[data-slot="mcp-server-name"]')?.textContent === "new-name", "SSE rename rendered");

  releaseComplete();
  await settleUntil(() => hostOAuth.querySelector('[data-slot="mcp-oauth-panel"]') === null, "oauth panel closed");
  expect(hostOAuth.querySelector('[data-slot="mcp-server-name"]')?.textContent).toBe("new-name");
});

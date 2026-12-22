import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Hono } from "hono";
import { loadConfig } from "../src/server/config.js";
import {
  mountSettingsRoutes,
  type SettingsRoutesDeps
} from "../src/server/modules/settings/settings-routes.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  CHATGPT_AUTH_ISSUER, CHATGPT_PLAN_SCOPE, CHATGPT_TOKEN_URL, type AuthStoreFile
} from "../src/server/modules/codex/codex-auth-store.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import type { JsonObject } from "../src/server/config/normalizers.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";
import { signInChatGptForTest } from "./helpers/codex.js";
import { tempDir } from "./helpers/temp.js";
import { configFileProblems } from "../src/server/config/file-check.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { flatFromFile } from "../src/server/config/file-layout.js";
import { configJson } from "./helpers/config-file.js";

const SETTINGS_ENV_KEYS = ["MANDATE_DATA_DIR"] as const;

type SettingsEnvKey = (typeof SETTINGS_ENV_KEYS)[number];

/** The saved config.json in the app's flat keys: what Settings saved, as the
 *  loader reads it (its grouped layout has a test of its own). */
function savedFlat(dir: string): Record<string, any> {
  return flatFromFile(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")));
}

function withSettingsApp(
  fn: (ctx: { dir: string; app: Hono }) => Promise<void> | void,
  env: Partial<Record<SettingsEnvKey, string | undefined>> = {},
  routeDeps: SettingsRoutesDeps = {},
  { fileMayBeInvalid = false }: { fileMayBeInvalid?: boolean } = {}
) {
  const dir = tempDir("md-settings-");
  const previous = snapshotEnv(SETTINGS_ENV_KEYS);

  for (const key of SETTINGS_ENV_KEYS) delete process.env[key];
  process.env.MANDATE_DATA_DIR = dir;
  for (const [key, value] of Object.entries(env) as [SettingsEnvKey, string | undefined][]) {
    restoreEnv(key, value);
  }

  const app = new Hono();
  mountSettingsRoutes(app, routeDeps);

  // Whatever a test saved, the server starts on it.
  const startsOn = () => {
    const file = path.join(dir, "config.json");
    if (!fileMayBeInvalid && fs.existsSync(file)) expect(configFileProblems(JSON.parse(fs.readFileSync(file, "utf8")))).toEqual([]);
  };
  return Promise.resolve(fn({ dir, app })).then(startsOn).finally(() => restoreEnvSnapshot(previous));
}

test("settings config: GET uses defaults without creating config.json or leaking secrets", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.ok).toBe(true);
    expect(body.models.default.model).toBe("");
    expect(body.models.default.reasoningEffort).toBe("provider-default");
    expect(body.models.default.modelFallbacks).toStrictEqual([]);
    expect(body.models.providers).toEqual({});
    expect(body.server.host).toBe("127.0.0.1");
    expect(body.server.port).toBe(4173);
    // Nobody's taste is built in: a preference is what the user writes.
    expect(body.agent.preferences).toBe("");
    expect(body.agent.compressionThresholdTokens).toBe(450000);
    expect(body.agent.managerModel).toEqual({ model: "", reasoningEffort: "provider-default" });
    expect(body.agent.workerModel).toEqual({ model: "", reasoningEffort: "provider-default" });
    expect(body.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, fast: false });
    expect(body.memory.embedding.model).toBe("");
    expect(body.memory.dream.enabled).toBe(true);
    expect(body.voice.apiKeyConfigured).toBe(false);
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(false);
  });
});

test("settings config: a service tier that is none of them is refused, and nothing is written", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const post = (body: unknown) => app.request("/api/settings/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const providers = { work: { type: "openai", apiKey: "sk-openai" } };
    const refused: unknown[] = [];
    for (const body of [
      { models: { default: { model: "work/gpt-5.5", serviceTier: "turbo" }, providers } },
      { models: { default: { model: "work/gpt-5.5", modelFallbacks: [{ model: "work/gpt-5-mini", serviceTier: 2 }] }, providers } },
      { models: { default: { model: "work/gpt-5.5" }, providers }, agent: { workerModel: { model: "work/gpt-5.5", serviceTier: "fast" } } }
    ]) {
      const res = await post(body);
      refused.push([res.status, (await res.json()).error]);
    }
    expect(refused).toEqual([
      [400, "serviceTier is not supported"],
      [400, "modelFallbacks entries.serviceTier must be a string"],
      [400, "workerModel.serviceTier is not supported"]
    ]);
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(false);
  });
});

// What the config POST refuses: a 400 with ok: false and an error naming the
// field. The provider type's error is pinned whole.
const rejections: { name: string; patch: Record<string, unknown>; error: RegExp }[] = [
  {
    name: "settings config: rejects unsupported agent model reasoning effort",
    patch: { agent: { managerModel: { model: "work/gpt-5.5", reasoningEffort: "extreme" } } },
    error: /reasoningEffort is not supported/
  },
  {
    name: "settings config: rejects unsupported default model reasoning effort",
    patch: { models: { default: { model: "work/gpt-5.5", reasoningEffort: "extreme" } } },
    error: /reasoningEffort is not supported/
  },
  {
    name: "settings config: rejects invalid server host",
    patch: { server: { host: " " } },
    error: /server\.host/
  },
  {
    name: "settings config: rejects invalid server port",
    patch: { server: { port: 70000 } },
    error: /server\.port/
  },
  {
    name: "settings config: rejects unsupported provider types",
    patch: { models: { providers: { proxy: { type: "unsupported-provider", apiKey: "sk-proxy" } } } },
    error: /^type is not supported$/
  },
  {
    name: "settings config: rejects an unknown model protocol",
    patch: { models: { providers: { proxy: { type: "custom", models: [{ id: "model-a", protocol: "smoke-signal" }] } } } },
    error: /models\[\]\.protocol/
  },
  {
    name: "settings config: rejects invalid provider model reasoning support",
    patch: {
      models: {
        providers: {
          work: {
            type: "openai",
            apiKey: "sk-work",
            models: [{ id: "gpt-5.5", input: ["text"], supportsReasoning: "force" }]
          }
        }
      }
    },
    error: /supportsReasoning must be a boolean/
  },
  {
    name: "settings config: rejects negative voice max session length",
    patch: { voice: { maxSessionMs: -1 } },
    error: /maxSessionMs/
  }
];

test.each(rejections)("$name", async ({ patch, error }) => {
  await withSettingsApp(async ({ app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch)
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(error);
  });
});

test("settings config: blank secret preserves current key and clear removes it", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        models: { providers: { myprovider: { type: "custom", apiKey: "sk-current" } } }
      }),
      "utf8"
    );

    let res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: { providers: { myprovider: { type: "custom", apiKey: "" } } }
      })
    });
    expect(res.status).toBe(200);
    let file = savedFlat(dir);
    expect(file.models.providers.myprovider.apiKey).toBe("sk-current");

    res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: { providers: { myprovider: { type: "custom", clearApiKey: true } } }
      })
    });
    expect(res.status).toBe(200);
    file = savedFlat(dir);
    expect(file.models.providers.myprovider.apiKey).toBe("");
  });
});

async function saveProxy(app: Hono, apiKey: string) {
  const res = await app.request("/api/settings/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: { providers: { proxy: { type: "custom", baseURL: "http://127.0.0.1:9/v1", apiKey, models: [{ id: "model-a", input: ["text"] }] } } } })
  });
  expect(res.status).toBe(200);
}

async function checkProxy(app: Hono, body: Record<string, unknown> = {}, name = "proxy") {
  const res = await app.request(`/api/settings/providers/${name}/check`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

test("settings provider check: a refused key fails with the status and the provider's message", async () => {
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    expect((await checkProxy(app)).body).toMatchObject({ ok: true, result: "failed", httpStatus: 401, message: "401 Unauthorized: bad key" });
  }, {}, { httpClient: { fetch: async () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401, statusText: "Unauthorized" }) } });
});

test("settings provider check: a failed check is never answered again from the cache; it is checked anew", async () => {
  let calls = 0;
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    expect((await checkProxy(app)).body.result).toBe("failed");
    expect((await checkProxy(app, { maxAgeMs: 3_600_000 })).body.result).toBe("ready");
    expect(calls).toBe(2);
  }, {}, { httpClient: { fetch: async () => {
    calls += 1;
    return calls === 1 ? new Response("down", { status: 503, statusText: "Service Unavailable" }) : Response.json({ data: [{ id: "model-a" }] });
  } } });
});

test("settings provider models: a listing for the old key that lands after a key change is never served for the new key", async () => {
  let releaseFirst: (() => void) | null = null;
  let calls = 0;
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    const first = app.request("/api/settings/providers/proxy/models");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await saveProxy(app, "sk-two");
    releaseFirst!();
    await first;
    const res = await app.request("/api/settings/providers/proxy/models");
    const body = await res.json();
    expect(body.models.map((m: { id: string }) => m.id)).toContain("model-for-sk-two");
    expect(body.models.map((m: { id: string }) => m.id)).not.toContain("model-for-sk-one");
  }, {}, { httpClient: { fetch: async (_url, init) => {
    calls += 1;
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const answer = () => Response.json({ data: [{ id: `model-for-${key}` }] });
    if (calls === 1) return new Promise<Response>((resolve) => { releaseFirst = () => resolve(answer()); });
    return answer();
  } } });
});

// OpenAI not answering the revocation does not keep the user signed in.
test("settings config: a sign-out OpenAI refuses to revoke still signs the provider out, and says so", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const saved = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: { providers: { codex: { type: "codex" } } } })
    });
    expect(saved.status).toBe(200);
    signInChatGptForTest("codex", dir);
    const res = await app.request("/api/settings/auth/codex/logout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerName: "codex" })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ revoked: false, auth: { status: "missing", configured: false } });
  }, {}, { httpClient: chatGptAuthServer({ onRevoke: () => new Response("unavailable", { status: 503 }) }) });
});

test("settings config: Codex link-only login skips opener, validates pasted callback, completes end-to-end, and cancels cleanly", async () => {
  // Verify HTTP routes (/start with openBrowser: false, /complete validation, /cancel).
  await withSettingsApp(async ({ app }) => {
    const startRes = await app.request("/api/settings/auth/codex/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerName: "codex", openBrowser: false })
    });
    expect(startRes.status).toBe(200);
    const started = await startRes.json();
    expect(started.ok).toBe(true);
    expect(started.opened).toBe(false);
    expect(typeof started.requestId).toBe("string");
    expect(String(started.url)).toContain("response_type=code");

    const badComplete = await app.request("/api/settings/auth/codex/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: started.requestId, callbackUrl: "not-a-url" })
    });
    expect(badComplete.status).toBe(400);
    expect((await badComplete.json()).ok).toBe(false);

    const cancelRes = await app.request("/api/settings/auth/codex/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: started.requestId })
    });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toMatchObject({ ok: true, cancelled: true });

    const statusRes = await app.request(`/api/settings/auth/codex/status?requestId=${encodeURIComponent(started.requestId)}`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ ok: true, status: "failed" });

    const missingCancel = await app.request("/api/settings/auth/codex/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req_unknown_missing" })
    });
    expect(missingCancel.status).toBe(200);
    expect(await missingCancel.json()).toEqual({ ok: true, cancelled: false, notFound: true });
  });

  // Verify SettingsService opener is never invoked with openBrowser: false and completeCodexLogin authenticates.
  const openedUrls: string[] = [];
  let nonce = "";
  const service = new SettingsService({
    configStore: new MemoryJsonStore<JsonObject>({ models: { providers: { codex: { type: "codex" } } } }),
    codexAuthStore: new MemoryJsonStore<AuthStoreFile>({}),
    opener: { openUrl: (url: string) => { openedUrls.push(url); return true; } },
    httpClient: chatGptAuthServer({ nonce: () => nonce, models: ["gpt-5.5"] }),
    codexCallbackPort: 0
  });
  const login = await service.startCodexLogin({ providerName: "codex", openBrowser: false });
  expect(login.opened).toBe(false);
  expect(openedUrls).toEqual([]);
  const authorize = new URL(login.url);
  nonce = authorize.searchParams.get("nonce") ?? "";
  const redirectUri = authorize.searchParams.get("redirect_uri") ?? "";
  const state = authorize.searchParams.get("state") ?? "";
  const done = await service.completeCodexLogin({
    requestId: login.requestId,
    callbackUrl: `${redirectUri}?code=manual-1&state=${encodeURIComponent(state)}&client_id=app_manual`
  });
  expect(done).toMatchObject({ status: "authenticated", providerName: "codex", email: "plan@example.test", models: ["gpt-5.5"] });
  expect(service.cancelCodexLogin({ requestId: login.requestId })).toMatchObject({
    cancelled: false,
    status: { status: "authenticated", providerName: "codex", models: ["gpt-5.5"] }
  });
});

test("settings config: voice proxy saves, sanitizes credentials, preserves auth on unrelated saves, and clears", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const save = (voice: Record<string, unknown>) => app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ voice })
    });

    // Rejects invalid proxy schemes.
    let res = await save({ proxy: "ftp://127.0.0.1:21" });
    expect(res.status).toBe(400);

    // Saves authenticated SOCKS5 proxy, strips userinfo from payload, marks proxyAuthConfigured.
    res = await save({ apiKey: "sk-voice", proxy: "socks5://alice:secret@127.0.0.1:1080" });
    expect(res.status).toBe(200);
    let body = await res.json();
    expect(body.voice.apiKeyConfigured).toBe(true);
    expect(body.voice.proxy).toBe("socks5://127.0.0.1:1080");
    expect(body.voice.proxyAuthConfigured).toBe(true);
    expect(savedFlat(dir).voice.proxy).toBe("socks5://alice:secret@127.0.0.1:1080");

    // Omitting proxy on an unrelated voice save preserves stored credentials.
    res = await save({ voice: "cedar" });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.voice.voice).toBe("cedar");
    expect(body.voice.proxy).toBe("socks5://127.0.0.1:1080");
    expect(body.voice.proxyAuthConfigured).toBe(true);
    expect(savedFlat(dir).voice.proxy).toBe("socks5://alice:secret@127.0.0.1:1080");

    // Explicit "direct" bypasses host proxy env vars and clears saved credentials.
    res = await save({ proxy: "direct" });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.voice.proxy).toBe("direct");
    expect(body.voice.proxyAuthConfigured).toBeUndefined();

    // Blank string resets to system default.
    res = await save({ proxy: "" });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.voice.proxy).toBeUndefined();
    expect(body.voice.proxyAuthConfigured).toBeUndefined();
  });
});

test("settings config: switching between OpenAI Live and Qwen Live preserves each provider's saved credentials and settings", async () => {
  await withSettingsApp(async ({ app }) => {
    const save = (voice: Record<string, unknown>) => app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ voice })
    });

    // Save OpenAI Live credentials and voice.
    let res = await save({
      provider: "openai",
      apiKey: "sk-openai-live",
      model: "gpt-live-1.1",
      voice: "cedar",
      delegationMode: "responses",
      delegationModel: "gpt-6-luna"
    });
    expect(res.status).toBe(200);

    // Switch to Qwen Live with its own API key, workspace ID, model, and voice.
    res = await save({
      provider: "qwen",
      region: "cn-beijing",
      workspaceId: "ws-demo",
      apiKey: "sk-dash-live",
      model: "qwen-audio-4.0-realtime-preview",
      voice: "zhixia",
      delegationMode: "responses",
      delegationModel: "qwen3.8-flash",
      delegationWebSearch: true
    });
    expect(res.status).toBe(200);
    let body = await res.json();
    expect(body.voice.provider).toBe("qwen");
    expect(body.voice.apiKeyConfigured).toBe(true);
    expect(body.voice.workspaceId).toBe("ws-demo");
    expect(body.voice.voice).toBe("zhixia");
    expect(body.voice.profiles.openai.apiKeyConfigured).toBe(true);
    expect(body.voice.profiles.openai.voice).toBe("cedar");
    expect(body.voice.profiles.qwen.apiKeyConfigured).toBe(true);
    expect(body.voice.profiles.qwen.workspaceId).toBe("ws-demo");

    // Switch back to OpenAI Live with only `{ provider: "openai" }`: previous OpenAI settings return intact.
    res = await save({ provider: "openai" });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.voice.provider).toBe("openai");
    expect(body.voice.apiKeyConfigured).toBe(true);
    expect(body.voice.model).toBe("gpt-live-1.1");
    expect(body.voice.voice).toBe("cedar");
    expect(body.voice.delegationModel).toBe("gpt-6-luna");
    expect(body.voice.profiles.qwen.apiKeyConfigured).toBe(true);
    expect(body.voice.profiles.qwen.voice).toBe("zhixia");
  });
});
test.each([
  { agent: { compressionThresholdTokens: 150000 } },
  { server: { port: 4599 } }
])("settings config: unknown agent keys are ignored and pruned on save (%j)", async (patch) => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        models: {
          default: { model: "claude/claude-sonnet-4-6", reasoningEffort: "medium" },
          providers: {
            claude: { type: "custom", baseURL: "https://gw.example.test/v1", apiKey: "sk-anthropic" }
          }
        },
        agent: {
          preferences: "Keep these preferences.",
          plannerModel: { model: "claude/claude-opus-4-7", reasoningEffort: "high" },
          plannerModelFallbacks: ["claude/claude-haiku-4-5"]
        }
      })
    );

    const before = await app.request("/api/settings/config");
    expect(before.status).toBe(200);
    const expectedAgent = {
      modelOverrides: { manager: false, worker: false },
      managerModel: { model: "claude/claude-sonnet-4-6", reasoningEffort: "medium" },
      workerModel: { model: "claude/claude-sonnet-4-6", reasoningEffort: "medium" },
      managerModelFallbacks: [],
      workerModelFallbacks: []
    };
    expect((await before.json()).agent).toMatchObject(expectedAgent);

    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch)
    });
    expect(res.status).toBe(200);
    expect((await res.json()).agent).toMatchObject(expectedAgent);

    const file = savedFlat(dir);
    expect(file.agent).toEqual({ preferences: "Keep these preferences.", ...patch.agent });
    if (patch.server) expect(file.port).toBe(patch.server.port);
  });
});

function snapshotEnv<K extends string>(keys: readonly K[]): Record<K, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<
    K,
    string | undefined
  >;
}

function restoreEnvSnapshot(snapshot: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(snapshot)) {
    restoreEnv(key, value);
  }
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

// --- Web search ---------------------------------------------------------

const readConfigFile = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
const postWebSearch = (app: Hono, webSearch: unknown) =>
  app.request("/api/settings/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ webSearch }) });

test("web search: each kind's setup is kept across choices; a blank key keeps the key, null removes it", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    expect((await postWebSearch(app, { use: "exa", kinds: { exa: { apiKey: " ex-key " } } })).status).toBe(200);
    expect(readConfigFile(dir).webSearch).toEqual({ use: "exa", kinds: { exa: { apiKey: "ex-key" } } });
    expect((await postWebSearch(app, { use: "searxng", kinds: { searxng: { address: "https://s.test" } } })).status).toBe(200);
    expect(readConfigFile(dir).webSearch).toEqual({ use: "searxng", kinds: { exa: { apiKey: "ex-key" }, searxng: { address: "https://s.test" } } });
    await postWebSearch(app, { kinds: { exa: { apiKey: "" } } });
    expect(readConfigFile(dir).webSearch.kinds.exa).toEqual({ apiKey: "ex-key" });
    const body = await (await postWebSearch(app, { kinds: { exa: { apiKey: null } } })).json();
    expect(readConfigFile(dir).webSearch.kinds.exa).toBeUndefined();
    expect(body.webSearch.kinds.find((k: { id: string }) => k.id === "exa").fields[0].configured).toBe(false);
    await postWebSearch(app, { kinds: { searxng: { address: "" } } });
    await postWebSearch(app, { use: "off" });
    expect(fs.existsSync(path.join(dir, "config.json")) ? readConfigFile(dir).webSearch : undefined).toBeUndefined();
  });
});

test("web search: an unknown kind, an unknown field, a bad address and a bad choice are refused", async () => {
  await withSettingsApp(async ({ app }) => {
    for (const [patch, error] of [
      [{ use: "bing" }, "webSearch.use is not supported"],
      [{ kinds: { bing: { apiKey: "x" } } }, "bing is not supported"],
      [{ kinds: { exa: { region: "cn" } } }, "region is not supported"],
      [{ kinds: { searxng: { address: "ftp://s.test" } } }, "Address must be an http or https address"],
      [{ kinds: { model: { effort: "huge" } } }, "effort is not supported"],
      [{ kinds: { exa: { apiKey: 7 } } }, "apiKey must be a string"]
    ] as const) {
      const res = await postWebSearch(app, patch);
      expect([res.status, (await res.json()).error]).toEqual([400, error]);
    }
  });
});

// --- ChatGPT sign-in ------------------------------------------------------

const signingKey = await generateKeyPair("RS256");
const signingJwk = { ...(await exportJWK(signingKey.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };

/** OpenAI's side of Sign in with ChatGPT: discovery, keys, the code
 *  exchange, revocation and the plan's model list. Any other GET answers with
 *  the keys, since the discovery answer may be cached from an earlier test. */
function chatGptAuthServer(options: {
  onRevoke?: (form: URLSearchParams) => Response;
  /** The nonce of the sign-in whose code is exchanged. */
  nonce?: () => string;
  models?: string[];
}): HttpClient {
  return {
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const form = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : "");
      if (url === `${CHATGPT_AUTH_ISSUER}/.well-known/openid-configuration`) {
        return Response.json({ issuer: CHATGPT_AUTH_ISSUER, jwks_uri: `${CHATGPT_AUTH_ISSUER}/jwks.json`, revocation_endpoint: `${CHATGPT_AUTH_ISSUER}/oauth/revoke` });
      }
      if (url === CHATGPT_TOKEN_URL && form.get("grant_type") === "authorization_code") {
        const idToken = await new SignJWT({ nonce: options.nonce?.() ?? "", email: "plan@example.test" })
          .setProtectedHeader({ alg: "RS256", kid: "test-key" })
          .setIssuer(CHATGPT_AUTH_ISSUER)
          .setAudience(form.get("client_id") ?? "")
          .setSubject("user-plan")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(signingKey.privateKey);
        return Response.json({
          access_token: "plan-access", refresh_token: "plan-refresh", id_token: idToken, expires_in: 3600,
          scope: `openid profile email offline_access resource.invoke ${CHATGPT_PLAN_SCOPE}`
        });
      }
      if (method === "POST" && form.get("token_type_hint") === "refresh_token") {
        return options.onRevoke?.(form) ?? new Response(null, { status: 200 });
      }
      if (url === "https://api.openai.com/v1/models") {
        return Response.json({ models: (options.models ?? []).map((slug) => ({ slug, visibility: "list" })) });
      }
      if (method === "GET") return Response.json({ keys: [signingJwk] });
      throw new Error(`unexpected request: ${method} ${url}`);
    }
  };
}

/** A whole browser sign-in through Settings, its callback answered as
 *  ChatGPT's redirect would; the config file afterwards and the login's status. */
async function signInThroughSettings(fileConfig: JsonObject, models: string[]) {
  const configStore = new MemoryJsonStore<JsonObject>(fileConfig);
  let nonce = "";
  const service = new SettingsService({
    configStore,
    codexAuthStore: new MemoryJsonStore<AuthStoreFile>({}),
    opener: { openUrl: () => true },
    httpClient: chatGptAuthServer({ nonce: () => nonce, models }),
    codexCallbackPort: 0
  });
  const login = await service.startCodexLogin({ providerName: "codex" });
  const authorize = new URL(login.url);
  nonce = authorize.searchParams.get("nonce") ?? "";
  const callback = (query: Record<string, string>) => {
    const url = new URL(authorize.searchParams.get("redirect_uri") ?? "");
    url.search = new URLSearchParams({ state: authorize.searchParams.get("state") ?? "", ...query }).toString();
    return loopbackGet(url);
  };
  try {
    expect(await callback({ code: "code-1", client_id: "app_issued" })).toBe(200);
  } finally {
    // No callback listener outlives the test.
    if (service.getCodexLoginStatus(login.requestId)?.status === "pending") await callback({ error: "access_denied" }).catch(() => 0);
  }
  return { file: configStore.read() as Record<string, any>, status: service.getCodexLoginStatus(login.requestId) };
}

/** The test's global fetch refuses every request: the callback listener is
 *  reached over the loopback directly, as a browser would. */
function loopbackGet(url: URL): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    }).on("error", reject);
  });
}

// The listed models go back to the page with the sign-in's status; the page
// decides what to save, so the server writes nothing to config.json.
test("settings sign-in: a sign-in through Settings carries the listed models in its status and leaves config.json as it was", async () => {
  for (const before of [
    { models: { providers: { codex: { type: "codex" } } } },
    { models: { default: { model: "codex/mine" }, providers: { codex: { type: "codex", models: [{ id: "mine" }] } } } }
  ]) {
    const { file, status } = await signInThroughSettings(structuredClone(before), ["gpt-5.5", "gpt-5.4"]);
    expect(status).toMatchObject({ status: "authenticated", email: "plan@example.test", accountId: "user-plan", models: ["gpt-5.5", "gpt-5.4"] });
    expect(file).toEqual(before);
  }
});

// A ChatGPT sign-in's models (models.planModels) are merged into the file as
// it is when the save lands: the sign-in can take minutes, and anything saved
// meanwhile stays.
describe("settings config: a ChatGPT sign-in's models", () => {
  const service = (file: JsonObject) => {
    const store = new MemoryJsonStore<JsonObject>(file);
    const svc = new SettingsService({ configStore: store, reloadConfig: () => loadConfig(undefined, store) });
    return { store, svc };
  };
  const saved = (store: MemoryJsonStore<JsonObject>) => flatFromFile(store.read()) as Record<string, any>;
  const plan = (models: string[], provider = "codex") => ({ models: { planModels: { provider, models } } });

  test("a default already set stays", () => {
    const { store, svc } = service({ models: { default: { model: "work/gpt-5" }, providers: { codex: { type: "codex" }, work: { type: "openai", apiKey: "sk-x", models: [{ id: "gpt-5" }] } } } });
    svc.updateConfig(plan(["gpt-5.5"]));
    expect(saved(store).models.providers.codex.models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.5"]);
    expect(saved(store).models.default.model).toBe("work/gpt-5");
  });

  test("a plan that has models, a provider of another type and a missing one are left as they are", () => {
    const file = { models: { providers: {
      codex: { type: "codex", models: [{ id: "gpt-5.4" }] },
      work: { type: "openai", apiKey: "sk-x" }
    } } };
    const { store, svc } = service(structuredClone(file));
    svc.updateConfig(plan(["gpt-5.5"]));
    svc.updateConfig(plan(["gpt-5.5"], "work"));
    svc.updateConfig(plan(["gpt-5.5"], "gone"));
    expect(saved(store).models.providers.codex.models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.4"]);
    expect(saved(store).models.providers.work.models).toBeUndefined();
    expect(saved(store).models.providers.gone).toBeUndefined();
    expect(saved(store).models.default?.model ?? "").toBe("");
  });

  test("a malformed one is refused", () => {
    const { svc } = service({ models: { providers: { codex: { type: "codex" } } } });
    expect(() => svc.updateConfig({ models: { planModels: "gpt-5.5" } })).toThrow("models.planModels must be an object");
    expect(() => svc.updateConfig(plan(["gpt-5.5"], "bad name"))).toThrow("models.planModels.provider is invalid");
    expect(() => svc.updateConfig({ models: { planModels: { provider: "codex", models: ["", 3] } } })).toThrow("models.planModels.models must be model ids");
  });
});

test("settings config: partial update of a legacy openai-compatible provider preserves model protocol and kinds", () => {
  const store = new MemoryJsonStore<JsonObject>({
    models: {
      providers: {
        gw: {
          type: "openai-compatible",
          baseURL: "https://old.example.test/v1",
          apiKey: "not-a-real-key",
          models: [
            { id: "claude-sonnet", protocol: "messages" },
            { id: "chat-model", protocol: "chat" },
            { id: "judge-model", kind: "decision" },
            { id: "embed-model", kind: "embedding" }
          ]
        }
      }
    }
  });
  const svc = new SettingsService({ configStore: store, reloadConfig: () => loadConfig(undefined, store) });

  const preview = svc.previewUpdateProvider("gw", { baseURL: "https://new.example.test/v1" });
  expect(preview.provider?.type).toBe("custom");
  expect(preview.provider?.baseURL).toBe("https://new.example.test/v1");
  expect(preview.provider?.models).toEqual([
    expect.objectContaining({ id: "claude-sonnet", protocol: "messages" }),
    expect.objectContaining({ id: "chat-model", protocol: "chat" }),
    expect.objectContaining({ id: "judge-model", kind: "decision" }),
    expect.objectContaining({ id: "embed-model", kind: "embedding" })
  ]);

  const updated = svc.updateConfig({
    models: {
      providers: {
        gw: { baseURL: "https://new.example.test/v1" }
      }
    }
  });
  expect(updated.models.providers.gw?.type).toBe("custom");
  expect(updated.models.providers.gw?.models).toEqual([
    expect.objectContaining({ id: "claude-sonnet", protocol: "messages" }),
    expect.objectContaining({ id: "chat-model", protocol: "chat" }),
    expect.objectContaining({ id: "judge-model", kind: "decision" }),
    expect.objectContaining({ id: "embed-model", kind: "embedding" })
  ]);
  const persisted = flatFromFile(store.read()) as Record<string, any>;
  expect(persisted.models.providers.gw.type).toBe("custom");
  expect(persisted.models.providers.gw.models).toEqual([
    expect.objectContaining({ id: "claude-sonnet", protocol: "messages" }),
    expect.objectContaining({ id: "chat-model", protocol: "chat" }),
    expect.objectContaining({ id: "judge-model", kind: "decision" }),
    expect.objectContaining({ id: "embed-model", kind: "embedding" })
  ]);
});

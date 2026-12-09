import { afterEach, expect, jest, test } from "bun:test";
import crypto from "node:crypto";
import http from "node:http";
import {
  type AuthStoreFile,
  CHATGPT_PLAN_SCOPE,
  CHATGPT_TOKEN_URL,
  codexAgentHost,
  getCodexAuthProfile,
  getCodexAuthStatus,
  getCodexRegistration,
  saveCodexRegistration
} from "../src/server/modules/codex/codex-auth-store.js";
import {
  CODEX_LOGIN_MESSAGES,
  cancelCodexBrowserLogin,
  completeCodexBrowserLogin,
  getCodexBrowserLoginStatus,
  signOutCodex,
  startCodexBrowserLogin,
  type IdTokenVerifier
} from "../src/server/modules/codex/codex-oauth.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import { signInChatGptForTest } from "./helpers/codex.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";

const PLAN_SCOPES = `openid profile email offline_access resource.invoke ${CHATGPT_PLAN_SCOPE}`;
const DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
const REVOKE_URL = "https://auth.openai.com/oauth/revoke";
const MODELS_URL = "https://api.openai.com/v1/models";

interface Sent { url: string; method: string; body: URLSearchParams; headers: Headers }

/** OpenAI's side of a sign-in: the token endpoint, the discovery document,
 *  the revocation endpoint and the plan's model list. */
function fakeOpenAI(options: {
  tokens?: Record<string, unknown>;
  tokenStatus?: number;
  models?: () => Response;
  revoke?: () => Response | Promise<Response>;
} = {}) {
  const sent: Sent[] = [];
  const httpClient: HttpClient = {
    async fetch(input, init) {
      const url = String(input);
      const body = new URLSearchParams(typeof init?.body === "string" || init?.body instanceof URLSearchParams ? init.body : "");
      sent.push({ url, method: init?.method ?? "GET", body, headers: new Headers(init?.headers) });
      if (url === CHATGPT_TOKEN_URL) {
        if (options.tokenStatus) return new Response("refused", { status: options.tokenStatus });
        return Response.json({
          access_token: "plan-access", refresh_token: "plan-refresh", id_token: "id-token", expires_in: 3600,
          scope: PLAN_SCOPES, ...options.tokens
        });
      }
      if (url === DISCOVERY_URL) {
        return Response.json({ issuer: "https://auth.openai.com", jwks_uri: "https://auth.openai.com/.well-known/jwks.json", revocation_endpoint: REVOKE_URL });
      }
      // Discovery is cached in the module, so the revocation is matched by its
      // body rather than by an endpoint a previous test may have cached.
      if (body.get("token_type_hint") === "refresh_token") return options.revoke?.() ?? new Response(null, { status: 200 });
      if (url === MODELS_URL) {
        return options.models?.() ?? Response.json({ models: [
          { slug: "gpt-5.5", visibility: "list" },
          { slug: "codex-internal", visibility: "hide" },
          { slug: "gpt-5.5-mini", visibility: "list" }
        ] });
      }
      throw new Error(`unexpected request: ${url}`);
    }
  };
  return { httpClient, sent };
}

function identity(subject = "user-1", email: string | undefined = "dev@example.test") {
  const calls: Array<{ idToken: string; expected: { oauthClient: string; nonce: string } }> = [];
  const verify: IdTokenVerifier = async (idToken, expected) => {
    calls.push({ idToken, expected });
    return { subject, ...(email ? { email } : {}) };
  };
  return { verify, calls };
}

/** A request to the callback listener on this machine's loopback. The tests'
 *  global fetch refuses every request, and a proxy the shell names could not
 *  reach the loopback anyway. */
function loopbackGet(url: URL | string): Promise<{ status: number; html: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let html = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { html += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, html }));
    }).on("error", reject);
  });
}

const openLogins: string[] = [];

/** Finishes any login a test left pending, so no callback listener outlives it. */
afterEach(async () => {
  for (const url of openLogins.splice(0)) {
    const params = new URL(url).searchParams;
    const callback = new URL(params.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: params.get("state")!, error: "access_denied" }).toString();
    await loopbackGet(callback).catch(() => {});
  }
});

async function start(providerName: string, store: MemoryJsonStore<AuthStoreFile>, deps: {
  httpClient: HttpClient; verifyIdToken?: IdTokenVerifier; onSignedIn?: (providerName: string, models: string[]) => void | Promise<void>;
}) {
  const login = await startCodexBrowserLogin(providerName, {
    httpClient: deps.httpClient,
    authStore: store,
    verifyIdToken: deps.verifyIdToken ?? identity().verify,
    callbackPort: 0,
    ...(deps.onSignedIn ? { onSignedIn: deps.onSignedIn } : {})
  });
  openLogins.push(login.url);
  const params = new URL(login.url).searchParams;
  /** The browser's return to Mandate: this attempt's state unless the query says otherwise. */
  const callback = async (query: Record<string, string>) => {
    const url = new URL(params.get("redirect_uri")!);
    url.search = new URLSearchParams({ state: params.get("state")!, ...query }).toString();
    return loopbackGet(url);
  };
  return { ...login, params, callback, status: () => getCodexBrowserLoginStatus(login.requestId) };
}

test("a first sign-in asks for a dynamic client with Mandate's name, PKCE and the plan scope", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const { httpClient } = fakeOpenAI();
  const login = await start("codex", store, { httpClient });
  const url = new URL(login.url);
  expect(`${url.origin}${url.pathname}`).toBe("https://auth.openai.com/api/accounts/authorize");
  const p = login.params;
  expect(p.get("response_type")).toBe("code");
  expect(p.get("client_id")).toBe("dynamic_agent_client");
  expect(p.get("agent_name_hint")).toBe("Mandate");
  expect(p.get("ext_agent_host_id")).toBe(codexAgentHost(store));
  expect(p.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
  expect(p.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  expect(p.get("scope")!.split(" ")).toEqual(PLAN_SCOPES.split(" "));
  expect(p.get("resource")).toBe("https://api.openai.com/v1");
  expect(p.get("code_challenge_method")).toBe("S256");
  expect(p.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(p.get("state")).toStartWith(`${login.requestId}.`);
  expect(p.get("nonce")).toBeTruthy();
  expect(p.has("login_hint")).toBe(false);
  expect(p.has("prompt")).toBe(false);
  expect(login.status()).toMatchObject({ status: "pending", providerName: "codex" });
});

test("a returning sign-in uses its registered client, hints its email, and is not re-consented", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  saveCodexRegistration("codex", { oauthClient: "app_one", subject: "user-1", email: "dev@example.test" }, store);
  const login = await start("codex", store, { httpClient: fakeOpenAI().httpClient });
  expect(login.params.get("client_id")).toBe("app_one");
  expect(login.params.get("login_hint")).toBe("dev@example.test");
  expect(login.params.has("agent_name_hint")).toBe(false);
  expect(login.params.has("prompt")).toBe(false);
});

test("a sign-in after the plan was declined asks for consent again", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  saveCodexRegistration("codex", { oauthClient: "app_one", subject: "user-1", planDeclined: true }, store);
  const login = await start("codex", store, { httpClient: fakeOpenAI().httpClient });
  expect(login.params.get("prompt")).toBe("consent");
  expect(login.params.has("login_hint")).toBe(false);
});

test("a first sign-in keeps the issued client, exchanges the code with PKCE and saves the account", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const { httpClient, sent } = fakeOpenAI();
  const who = identity("user-1", "dev@example.test");
  const heard: Array<{ providerName: string; models: string[]; statusDuring: string | undefined }> = [];
  let login!: Awaited<ReturnType<typeof start>>;
  login = await start("codex", store, {
    httpClient, verifyIdToken: who.verify,
    onSignedIn: async (providerName, models) => {
      await Bun.sleep(5);
      heard.push({ providerName, models, statusDuring: login.status()?.status });
    }
  });
  const page = await login.callback({ code: "auth-code", client_id: "app_issued" });
  expect(page.status).toBe(200);
  expect(page.html).toContain("Authorization Complete");

  const exchange = sent.find(request => request.url === CHATGPT_TOKEN_URL)!;
  expect(exchange.method).toBe("POST");
  const verifier = exchange.body.get("code_verifier")!;
  expect(Object.fromEntries(exchange.body)).toEqual({
    grant_type: "authorization_code",
    client_id: "app_issued",
    code: "auth-code",
    code_verifier: verifier,
    redirect_uri: login.params.get("redirect_uri")!,
    resource: "https://api.openai.com/v1"
  });
  expect(crypto.createHash("sha256").update(verifier).digest("base64url")).toBe(login.params.get("code_challenge")!);
  expect(who.calls).toEqual([{ idToken: "id-token", expected: { oauthClient: "app_issued", nonce: login.params.get("nonce")! } }]);

  const models = sent.find(request => request.url === MODELS_URL)!;
  expect(models.headers.get("authorization")).toBe("Bearer plan-access");
  // The after-sign-in step ran, with the listed models, before the sign-in read as done.
  expect(heard).toEqual([{ providerName: "codex", models: ["gpt-5.5", "gpt-5.5-mini"], statusDuring: "pending" }]);
  expect(login.status()).toEqual({
    status: "authenticated", providerName: "codex", email: "dev@example.test", accountId: "user-1", models: ["gpt-5.5", "gpt-5.5-mini"]
  });
  expect(getCodexRegistration("codex", store)).toEqual({ oauthClient: "app_issued", subject: "user-1", email: "dev@example.test" });
  expect(getCodexAuthProfile("codex", store)).toMatchObject({
    oauthClient: "app_issued", subject: "user-1", email: "dev@example.test",
    access: "plan-access", refresh: "plan-refresh", scopes: PLAN_SCOPES.split(" ")
  });
  expect(getCodexAuthStatus("codex", store).status).toBe("authenticated");

  // The attempt is over: its state no longer signs anyone in.
  expect((await login.callback({ code: "again", client_id: "app_issued" })).status).toBe(400);
});

test("a returning sign-in may omit the client id and keeps its registration", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  saveCodexRegistration("codex", { oauthClient: "app_one", subject: "user-1", email: "dev@example.test" }, store);
  const { httpClient, sent } = fakeOpenAI();
  const login = await start("codex", store, { httpClient });
  expect((await login.callback({ code: "auth-code" })).status).toBe(200);
  expect(sent.find(request => request.url === CHATGPT_TOKEN_URL)!.body.get("client_id")).toBe("app_one");
  expect(login.status()).toMatchObject({ status: "authenticated", accountId: "user-1" });
  expect(getCodexAuthProfile("codex", store)?.oauthClient).toBe("app_one");
});

test("the issued client is registered before the exchange, so a failed exchange does not register Mandate again", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const login = await start("codex", store, { httpClient: fakeOpenAI({ tokenStatus: 400 }).httpClient });
  const page = await login.callback({ code: "expired-code", client_id: "app_issued" });
  expect(page.status).toBe(500);
  expect(login.status()).toEqual({ status: "failed", providerName: "codex", error: "ChatGPT token exchange failed: HTTP 400" });
  expect(getCodexRegistration("codex", store)).toEqual({ oauthClient: "app_issued" });
  expect(getCodexAuthProfile("codex", store)).toBeNull();
  const next = await start("codex", store, { httpClient: fakeOpenAI().httpClient });
  expect(next.params.get("client_id")).toBe("app_issued");
});

for (const client_id of [undefined, "dynamic_agent_client"]) {
  test(`a first sign-in whose callback carries ${client_id ?? "no client id"} is incomplete`, async () => {
    const store = new MemoryJsonStore<AuthStoreFile>({});
    const { httpClient, sent } = fakeOpenAI();
    const login = await start("codex", store, { httpClient });
    const page = await login.callback({ code: "auth-code", ...(client_id ? { client_id } : {}) });
    expect(page.status).toBe(400);
    expect(login.status()).toEqual({ status: "failed", providerName: "codex", error: CODEX_LOGIN_MESSAGES.incomplete });
    expect(sent).toEqual([]);
    expect(getCodexRegistration("codex", store)).toBeNull();
  });
}

test("a returning sign-in that comes back with another client is another account", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  saveCodexRegistration("codex", { oauthClient: "app_one", subject: "user-1" }, store);
  const { httpClient, sent } = fakeOpenAI();
  const login = await start("codex", store, { httpClient });
  expect((await login.callback({ code: "auth-code", client_id: "app_two" })).status).toBe(400);
  expect(login.status()).toEqual({ status: "failed", providerName: "codex", error: CODEX_LOGIN_MESSAGES.otherAccount });
  expect(sent).toEqual([]);
  expect(getCodexRegistration("codex", store)).toEqual({ oauthClient: "app_one", subject: "user-1" });
});

test("a returning sign-in by a different person is another account and keeps the signed-in one", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  signInChatGptForTest("codex", store, {}, { oauthClient: "app_one", subject: "user-1" });
  const login = await start("codex", store, { httpClient: fakeOpenAI().httpClient, verifyIdToken: identity("user-2").verify });
  expect((await login.callback({ code: "auth-code" })).status).toBe(400);
  expect(login.status()).toEqual({ status: "failed", providerName: "codex", error: CODEX_LOGIN_MESSAGES.otherAccount });
  expect(getCodexAuthProfile("codex", store)).toMatchObject({ subject: "user-1", access: "test-access" });
  expect(getCodexRegistration("codex", store)?.subject).toBe("user-1");
});

test("a sign-in that does not grant plan usage reads as noPlan and drops the old tokens", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  signInChatGptForTest("codex", store, {}, { oauthClient: "app_one", subject: "user-1" });
  let signedIn = 0;
  const login = await start("codex", store, {
    httpClient: fakeOpenAI({ tokens: { scope: "openid profile email offline_access" } }).httpClient,
    onSignedIn: () => { signedIn++; }
  });
  expect((await login.callback({ code: "auth-code" })).status).toBe(400);
  expect(login.status()).toEqual({ status: "failed", providerName: "codex", error: CODEX_LOGIN_MESSAGES.noPlan });
  expect(signedIn).toBe(0);
  expect(getCodexAuthProfile("codex", store)).toBeNull();
  expect(getCodexRegistration("codex", store)).toEqual({ oauthClient: "app_one", subject: "user-1", email: "dev@example.test", planDeclined: true });
  expect(getCodexAuthStatus("codex", store)).toMatchObject({ status: "noPlan", configured: false });
  const next = await start("codex", store, { httpClient: fakeOpenAI().httpClient });
  expect(next.params.get("prompt")).toBe("consent");
  expect(next.params.get("login_hint")).toBe("dev@example.test");

  // Allowing it this time clears the decline.
  expect((await next.callback({ code: "auth-code-2" })).status).toBe(200);
  expect(getCodexRegistration("codex", store)?.planDeclined).toBeUndefined();
  expect(getCodexAuthStatus("codex", store).status).toBe("authenticated");
});

for (const [name, models] of [
  ["refused", () => new Response("no", { status: 503 })],
  ["unreadable", () => Response.json({ data: [] })],
  ["unreachable", () => { throw new Error("connect ECONNREFUSED"); }]
] as const) {
  test(`a model list that is ${name} does not fail the sign-in`, async () => {
    const store = new MemoryJsonStore<AuthStoreFile>({});
    const heard: string[][] = [];
    const login = await start("codex", store, {
      httpClient: fakeOpenAI({ models }).httpClient,
      onSignedIn: (_providerName, listed) => { heard.push(listed); }
    });
    expect((await login.callback({ code: "auth-code", client_id: "app_issued" })).status).toBe(200);
    expect(heard).toEqual([[]]);
    expect(login.status()).toMatchObject({ status: "authenticated", models: [] });
  });
}

test("a failing after-sign-in step does not fail the sign-in", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const login = await start("codex", store, {
    httpClient: fakeOpenAI().httpClient,
    onSignedIn: () => { throw new Error("could not add models"); }
  });
  expect((await login.callback({ code: "auth-code", client_id: "app_issued" })).status).toBe(200);
  expect(login.status()).toMatchObject({ status: "authenticated", models: ["gpt-5.5", "gpt-5.5-mini"] });
});

test("a callback with another state is refused and leaves the attempt waiting", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const { httpClient, sent } = fakeOpenAI();
  const login = await start("codex", store, { httpClient });
  const page = await login.callback({ state: `${login.requestId}.forged`, code: "auth-code", client_id: "app_issued" });
  expect(page.status).toBe(400);
  expect(page.html).toContain("Invalid or expired login request.");
  expect(login.status()?.status).toBe("pending");
  expect(sent).toEqual([]);
  expect(getCodexRegistration("codex", store)).toBeNull();
  // Another path on the listener is not the callback.
  const other = new URL(login.params.get("redirect_uri")!);
  other.pathname = "/other";
  expect((await loopbackGet(other)).status).toBe(404);
});

test("a callback that reports an error or carries no code fails the attempt", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const denied = await start("codex", store, { httpClient: fakeOpenAI().httpClient });
  const page = await denied.callback({ error: "access_denied", error_description: "The user said <no>." });
  expect(page.status).toBe(400);
  expect(page.html).toContain("The user said &lt;no&gt;.");
  expect(denied.status()).toEqual({ status: "failed", providerName: "codex", error: "The user said <no>." });

  const empty = await start("codex", store, { httpClient: fakeOpenAI().httpClient });
  expect((await empty.callback({ client_id: "app_issued" })).status).toBe(400);
  expect(empty.status()).toEqual({ status: "failed", providerName: "codex", error: "Missing authorization code." });
});

test("an attempt nobody finishes times out", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  jest.useFakeTimers();
  try {
    const login = await start("codex", store, { httpClient: fakeOpenAI().httpClient });
    jest.advanceTimersByTime(5 * 60_000 - 1);
    expect(login.status()?.status).toBe("pending");
    jest.advanceTimersByTime(1);
    expect(login.status()).toEqual({ status: "failed", providerName: "codex", error: CODEX_LOGIN_MESSAGES.timedOut });
    // The listener's delayed stop.
    jest.advanceTimersByTime(1_000);
  } finally {
    jest.useRealTimers();
  }
});

test("an unknown request id has no status", () => {
  expect(getCodexBrowserLoginStatus("no-such-request")).toBeNull();
});

test("signing out deletes the tokens, then revokes their refresh token, and keeps the registration", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  signInChatGptForTest("codex", store, {}, { oauthClient: "app_one", subject: "user-1" });
  const heldDuringRevoke: boolean[] = [];
  const fake = fakeOpenAI({ revoke: () => {
    heldDuringRevoke.push(getCodexAuthProfile("codex", store) !== null);
    return new Response(null, { status: 200 });
  } });
  expect(await signOutCodex("codex", { httpClient: fake.httpClient, authStore: store })).toEqual({ revoked: true });
  const revoke = fake.sent.find(request => request.body.get("token_type_hint") === "refresh_token")!;
  expect(revoke.method).toBe("POST");
  expect(Object.fromEntries(revoke.body)).toEqual({ token: "test-refresh", token_type_hint: "refresh_token", client_id: "app_one" });
  // Gone before OpenAI is asked: the revocation uses what was read first.
  expect(heldDuringRevoke).toEqual([false]);
  expect(getCodexAuthProfile("codex", store)).toBeNull();
  expect(getCodexAuthStatus("codex", store).status).toBe("missing");
  expect(getCodexRegistration("codex", store)).toEqual({ oauthClient: "app_one", subject: "user-1" });
});

// A sign-in that finishes while OpenAI is still revoking the old session keeps
// its own tokens: the sign-out does not delete them after the fact.
test("a sign-in saved while the sign-out's revocation is on its way survives the sign-out", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  signInChatGptForTest("codex", store, { refresh_token: "old-refresh" }, { oauthClient: "app_one", subject: "user-1" });
  let answer!: (response: Response) => void;
  let asked!: () => void;
  const revokeAsked = new Promise<void>((resolve) => { asked = resolve; });
  const fake = fakeOpenAI({ revoke: () => {
    asked();
    return new Promise<Response>((resolve) => { answer = resolve; });
  } });
  const signingOut = signOutCodex("codex", { httpClient: fake.httpClient, authStore: store });
  await revokeAsked;
  signInChatGptForTest("codex", store, { access_token: "new-access", refresh_token: "new-refresh" }, { oauthClient: "app_one", subject: "user-1" });
  answer(new Response(null, { status: 200 }));
  expect(await signingOut).toEqual({ revoked: true });
  const revoke = fake.sent.find(request => request.body.get("token_type_hint") === "refresh_token")!;
  expect(revoke.body.get("token")).toBe("old-refresh");
  expect(getCodexAuthProfile("codex", store)).toMatchObject({ access: "new-access", refresh: "new-refresh" });
  expect(getCodexAuthStatus("codex", store).status).toBe("authenticated");
});

for (const [name, revoke] of [
  ["refuses", () => new Response("no", { status: 500 })],
  ["cannot be reached", () => { throw new Error("connect ECONNREFUSED"); }]
] as const) {
  test(`signing out still deletes the tokens when the revocation ${name}`, async () => {
    const store = new MemoryJsonStore<AuthStoreFile>({});
    signInChatGptForTest("codex", store);
    const fake = fakeOpenAI({ revoke });
    expect(await signOutCodex("codex", { httpClient: fake.httpClient, authStore: store })).toEqual({ revoked: false });
    expect(getCodexAuthProfile("codex", store)).toBeNull();
  });
}

test("signing out a provider that is not signed in asks nothing of OpenAI", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const fake = fakeOpenAI();
  expect(await signOutCodex("codex", { httpClient: fake.httpClient, authStore: store })).toEqual({ revoked: true });
  expect(fake.sent).toEqual([]);
});

test("manual callback URL completion exchanges the code with PKCE, saves tokens, and leaves validation errors recoverable", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const fake = fakeOpenAI();
  const id = identity("user-manual", "manual@example.test");
  const login = await start("codex", store, { httpClient: fake.httpClient, verifyIdToken: id.verify });
  const params = new URL(login.url).searchParams;
  const redirectUri = params.get("redirect_uri")!;
  const state = params.get("state")!;

  // Bad input or wrong state refuses without cancelling the pending sign-in.
  await expect(completeCodexBrowserLogin(login.requestId, "not-a-callback")).rejects.toThrow(/full redirect URL/i);
  await expect(
    completeCodexBrowserLogin(login.requestId, `${redirectUri}?code=abc&state=wrong-state&client_id=app_manual`)
  ).rejects.toThrow(/does not match/i);
  await expect(
    completeCodexBrowserLogin(login.requestId, `${redirectUri}?state=${encodeURIComponent(state)}`)
  ).rejects.toThrow(/authorization code/i);
  expect(getCodexBrowserLoginStatus(login.requestId)?.status).toBe("pending");

  // Full redirected loopback URL completes the same PKCE attempt.
  const fullCallback = `${redirectUri}?code=manual-code&state=${encodeURIComponent(state)}&client_id=app_manual`;
  const done = await completeCodexBrowserLogin(login.requestId, fullCallback);
  expect(done).toEqual({
    status: "authenticated",
    providerName: "codex",
    email: "manual@example.test",
    accountId: "user-manual",
    models: ["gpt-5.5", "gpt-5.5-mini"]
  });
  expect(getCodexAuthStatus("codex", store).status).toBe("authenticated");
  const exchange = fake.sent.find((req) => req.url === CHATGPT_TOKEN_URL)!;
  expect(exchange.body.get("code")).toBe("manual-code");
  expect(exchange.body.get("client_id")).toBe("app_manual");
  expect(exchange.body.get("redirect_uri")).toBe(redirectUri);
  // Repeating completion on an already-authenticated request returns the saved result without re-exchanging.
  expect(await completeCodexBrowserLogin(login.requestId, fullCallback)).toEqual(done);
  expect(fake.sent.filter((req) => req.url === CHATGPT_TOKEN_URL)).toHaveLength(1);
});

test("manual callback also accepts a bare query string and racing loopback callback exchanges only once", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  let exchangeStarted!: () => void;
  const startedExchange = new Promise<void>((resolve) => { exchangeStarted = resolve; });
  let releaseExchange!: () => void;
  let exchangeCalls = 0;
  const baseFake = fakeOpenAI();
  const httpClient: HttpClient = {
    async fetch(input, init) {
      if (String(input) === CHATGPT_TOKEN_URL) {
        exchangeCalls += 1;
        exchangeStarted();
        await new Promise<void>((resolve) => { releaseExchange = resolve; });
      }
      return baseFake.httpClient.fetch(input, init);
    }
  };
  const login = await start("codex", store, { httpClient, verifyIdToken: identity("user-race", "race@example.test").verify });
  const state = new URL(login.url).searchParams.get("state")!;

  const loopbackPromise = login.callback({ code: "race-code", client_id: "app_race" });
  await startedExchange;
  const manualPromise = completeCodexBrowserLogin(
    login.requestId,
    `?code=race-code&state=${encodeURIComponent(state)}&client_id=app_race`
  );
  releaseExchange();
  const [manualResult, loopbackResult] = await Promise.all([manualPromise, loopbackPromise]);

  expect(exchangeCalls).toBe(1);
  expect(manualResult.status).toBe("authenticated");
  expect(loopbackResult.status).toBe(200);
});

test("cancelling a pending login marks it cancelled and refuses later completion", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  const fake = fakeOpenAI();
  const login = await start("codex", store, { httpClient: fake.httpClient });
  expect(cancelCodexBrowserLogin(login.requestId)).toBe(true);
  expect(getCodexBrowserLoginStatus(login.requestId)).toEqual({
    status: "failed",
    providerName: "codex",
    error: CODEX_LOGIN_MESSAGES.cancelled,
    cancelled: true
  });
  expect(cancelCodexBrowserLogin(login.requestId)).toBe(false);
  const stale = await completeCodexBrowserLogin(login.requestId, "http://127.0.0.1:1455/auth/callback?code=x&state=y");
  expect(stale.status).toBe("failed");
});

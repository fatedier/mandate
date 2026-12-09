import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type AuthStoreFile,
  CHATGPT_PLAN_SCOPE,
  CHATGPT_TOKEN_URL,
  CODEX_AUTH_MESSAGES,
  codexAgentHost,
  codexProfileId,
  deleteCodexAuthProfile,
  getCodexAuthProfile,
  getCodexAuthStatus,
  getCodexRegistration,
  resolveCodexAccess,
  saveCodexProfile,
  saveCodexRegistration
} from "../src/server/modules/codex/codex-auth-store.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import { codexAuthStore, signInChatGptForTest } from "./helpers/codex.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";
import { tempDir } from "./helpers/temp.js";

const PLAN_SCOPES = `openid profile email offline_access resource.invoke ${CHATGPT_PLAN_SCOPE}`;

function expiredStore() {
  const store = codexAuthStore();
  const data = store.read();
  (data.profiles!["codex:default"] as { expiresAt: number }).expiresAt = 0;
  store.write(data);
  return store;
}

test("a ChatGPT sign-in is saved with private file permissions and reads as authenticated", async () => {
  const dir = tempDir("md-codex-auth-");
  const profile = signInChatGptForTest("codex", dir, {}, { oauthClient: "app_one", subject: "user-1", email: "dev@example.test" });

  expect(codexProfileId("codex")).toBe("codex:default");
  expect(profile).toMatchObject({
    oauthClient: "app_one", subject: "user-1", email: "dev@example.test",
    access: "test-access", refresh: "test-refresh", scopes: PLAN_SCOPES.split(" ")
  });
  expect(getCodexAuthStatus("codex", dir)).toEqual({
    status: "authenticated", configured: true, accountId: "user-1", email: "dev@example.test"
  });
  expect((await resolveCodexAccess("codex", dir)).access).toBe("test-access");

  const authPath = path.join(dir, "auth.json");
  expect(fs.existsSync(authPath)).toBe(true);
  if (process.platform !== "win32") expect(fs.statSync(authPath).mode & 0o777).toBe(0o600);
});

test("signing out drops the tokens but keeps the registration for the next sign-in", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  signInChatGptForTest("codex", store, {}, { oauthClient: "app_one", subject: "user-1", email: "dev@example.test" });
  deleteCodexAuthProfile("codex", store);

  expect(getCodexAuthProfile("codex", store)).toBeNull();
  expect(getCodexAuthStatus("codex", store)).toEqual({ status: "missing", configured: false, accountId: "", email: "dev@example.test" });
  expect(getCodexRegistration("codex", store)).toEqual({ oauthClient: "app_one", subject: "user-1", email: "dev@example.test" });
  await expect(resolveCodexAccess("codex", store)).rejects.toThrow(CODEX_AUTH_MESSAGES.notSignedIn("codex"));
});

test("the auth store matches provider names exactly", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  signInChatGptForTest("Codex", store);
  expect(getCodexAuthStatus("codex", store)).toMatchObject({ status: "missing", configured: false });
  expect(getCodexRegistration("codex", store)).toBeNull();
  await expect(resolveCodexAccess("codex", store)).rejects.toThrow(CODEX_AUTH_MESSAGES.notSignedIn("codex"));
});

test("an older Codex CLI profile without a client reads as sign in again", async () => {
  const store = new MemoryJsonStore<AuthStoreFile>({
    profiles: {
      "codex:default": {
        access: "old-access", refresh: "old-refresh", expiresAt: Date.now() + 3_600_000,
        accountId: "acct_old", email: "old@example.test", updatedAt: new Date().toISOString()
      }
    }
  });
  expect(getCodexAuthStatus("codex", store)).toEqual({ status: "reauth", configured: false, accountId: "", email: "" });
  expect(getCodexAuthProfile("codex", store)).toBeNull();
  await expect(resolveCodexAccess("codex", store, { httpClient: neverHttp })).rejects.toThrow(CODEX_AUTH_MESSAGES.signInAgain("codex"));
});

test("a sign-in that declined plan usage reads as noPlan, with or without tokens", async () => {
  const declined = new MemoryJsonStore<AuthStoreFile>({});
  saveCodexRegistration("codex", { oauthClient: "app_one", subject: "user-1", email: "dev@example.test", planDeclined: true }, declined);
  expect(getCodexAuthStatus("codex", declined)).toEqual({ status: "noPlan", configured: false, accountId: "", email: "dev@example.test" });
  await expect(resolveCodexAccess("codex", declined)).rejects.toThrow(CODEX_AUTH_MESSAGES.notSignedIn("codex"));

  // A registration without the decline, and no tokens, is simply signed out.
  saveCodexRegistration("codex", { oauthClient: "app_one" }, declined);
  expect(getCodexAuthStatus("codex", declined).status).toBe("missing");

  const identityOnly = new MemoryJsonStore<AuthStoreFile>({});
  signInChatGptForTest("codex", identityOnly, { scope: "openid profile email offline_access" });
  expect(getCodexAuthStatus("codex", identityOnly)).toMatchObject({ status: "noPlan", configured: false, accountId: "user-test" });
  await expect(resolveCodexAccess("codex", identityOnly, { httpClient: neverHttp })).rejects.toThrow(CODEX_AUTH_MESSAGES.notSignedIn("codex"));
});

test("the installation's agent host is made once and kept", () => {
  const dir = tempDir("md-codex-auth-");
  const first = codexAgentHost(dir);
  expect(first).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(codexAgentHost(dir)).toBe(first);
  signInChatGptForTest("codex", dir);
  deleteCodexAuthProfile("codex", dir);
  expect(codexAgentHost(dir)).toBe(first);
  expect(JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8")).agentHost).toBe(first);
  expect(codexAgentHost(tempDir("md-codex-auth-"))).not.toBe(first);
});

test("a refresh posts the refresh token, client and resource without a scope, and saves the rotation", async () => {
  const store = expiredStore();
  let captured = null as { url: string; init?: RequestInit } | null;
  const httpClient: HttpClient = {
    async fetch(input, init) {
      captured = { url: String(input), init };
      return Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
    }
  };
  const profile = await resolveCodexAccess("codex", store, { httpClient });

  expect(profile).toMatchObject({ access: "new-access", refresh: "new-refresh", oauthClient: "app_test_client", subject: "user-test" });
  expect(profile.expiresAt).toBeGreaterThan(Date.now() + 3_000_000);
  // The refresh answer named no scope: the granted ones stay.
  expect(profile.scopes).toContain(CHATGPT_PLAN_SCOPE);
  expect(getCodexAuthProfile("codex", store)).toEqual(profile);
  expect(captured?.url).toBe(CHATGPT_TOKEN_URL);
  expect(captured?.init?.method).toBe("POST");
  const body = new URLSearchParams(String(captured?.init?.body));
  expect(Object.fromEntries(body)).toEqual({
    grant_type: "refresh_token",
    client_id: "app_test_client",
    refresh_token: "test-refresh",
    resource: "https://api.openai.com/v1"
  });
  expect(body.has("scope")).toBe(false);
  expect(new Headers(captured?.init?.headers).get("user-agent")).toBe("mandate/0.1.0");
});

test("a token that is still valid is used without a refresh", async () => {
  const store = codexAuthStore();
  expect((await resolveCodexAccess("codex", store, { httpClient: neverHttp })).access).toBe("test-access");
});

for (const refresh_token of [undefined, ""]) {
  test(`a refresh keeps the existing refresh token when the replacement is ${JSON.stringify(refresh_token)}`, async () => {
    const store = expiredStore();
    const profile = await resolveCodexAccess("codex", store, {
      httpClient: { async fetch() { return Response.json({ access_token: "new-access", refresh_token }); } }
    });
    expect(profile.refresh).toBe("test-refresh");
    expect(profile.access).toBe("new-access");
    expect(getCodexAuthProfile("codex", store)?.refresh).toBe("test-refresh");
  });
}

test("concurrent refreshes share one request and persist one token rotation", async () => {
  const store = expiredStore();
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let requests = 0;
  const deps = { httpClient: { async fetch() {
    requests++;
    started.resolve();
    await released.promise;
    return Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600 });
  } } };
  const first = resolveCodexAccess("codex", store, deps);
  await started.promise;
  const others = Array.from({ length: 8 }, () => resolveCodexAccess("codex", store, deps));
  released.resolve();
  const profiles = await Promise.all([first, ...others]);
  expect(requests).toBe(1);
  expect(profiles.every(profile => profile.access === "rotated-access" && profile.refresh === "rotated-refresh")).toBe(true);
  // A delayed 401 from the previous generation must reuse this rotation.
  expect((await resolveCodexAccess("codex", store, { ...deps, rejectedAccessToken: "test-access" })).access)
    .toBe("rotated-access");
  expect(requests).toBe(1);
  // A 401 for the current token refreshes again, with the rotated refresh token.
  let sent = "";
  await resolveCodexAccess("codex", store, { rejectedAccessToken: "rotated-access", httpClient: { async fetch(_input, init) {
    sent = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
    return Response.json({ access_token: "third-access", refresh_token: "third-refresh" });
  } } });
  expect(sent).toBe("rotated-refresh");
});

test("refreshes of different providers in one store are not shared", async () => {
  const store = expiredStore();
  signInChatGptForTest("other", store, { access_token: "other-access", refresh_token: "other-refresh", expires_in: 1 });
  const sent: string[] = [];
  const httpClient: HttpClient = { async fetch(_input, init) {
    const refresh = new URLSearchParams(String(init?.body)).get("refresh_token")!;
    sent.push(refresh);
    return Response.json({ access_token: `${refresh}-renewed` });
  } };
  const [codex, other] = await Promise.all([
    resolveCodexAccess("codex", store, { httpClient }),
    resolveCodexAccess("other", store, { httpClient })
  ]);
  expect(sent.sort()).toEqual(["other-refresh", "test-refresh"]);
  expect([codex.access, other.access]).toEqual(["test-refresh-renewed", "other-refresh-renewed"]);
});

test("a refresh failure releases the shared owner so a later attempt can recover", async () => {
  const store = expiredStore();
  const released = Promise.withResolvers<void>();
  let requests = 0;
  const deps = { httpClient: { async fetch() {
    requests++;
    if (requests === 1) {
      await released.promise;
      return new Response("failed", { status: 503 });
    }
    return Response.json({ access_token: "recovered" });
  } } };
  const pending = [resolveCodexAccess("codex", store, deps), resolveCodexAccess("codex", store, deps)];
  released.resolve();
  const results = await Promise.allSettled(pending);
  expect(results.every(result => result.status === "rejected")).toBe(true);
  expect(String((results[0] as PromiseRejectedResult).reason)).toContain("HTTP 503");
  expect(requests).toBe(1);
  // A server failure is not a refused session.
  expect(getCodexAuthStatus("codex", store).status).toBe("authenticated");
  expect(getCodexAuthProfile("codex", store)?.access).toBe("test-access");
  expect((await resolveCodexAccess("codex", store, deps)).access).toBe("recovered");
  expect(requests).toBe(2);
});

test("a refresh rejects malformed credentials without overwriting the store", async () => {
  const store = expiredStore();
  const original = store.snapshot();
  await expect(resolveCodexAccess("codex", store, {
    httpClient: { async fetch() { return Response.json({ refresh_token: "new-refresh" }); } }
  })).rejects.toThrow(/invalid credentials/);
  expect(store.snapshot()).toEqual(original);
});

for (const status of [400, 401]) {
  test(`a refresh refused with HTTP ${status} needs a new sign-in and is not tried again`, async () => {
    const store = expiredStore();
    let requests = 0;
    const httpClient: HttpClient = { async fetch() {
      requests++;
      return Response.json({ error: "invalid_grant" }, { status });
    } };
    await expect(resolveCodexAccess("codex", store, { httpClient })).rejects.toThrow(CODEX_AUTH_MESSAGES.signInAgain("codex"));
    expect(getCodexAuthStatus("codex", store)).toMatchObject({ status: "reauth", configured: false });
    expect(getCodexAuthProfile("codex", store)?.refreshRejected).toBe(true);
    await expect(resolveCodexAccess("codex", store, { httpClient })).rejects.toThrow(CODEX_AUTH_MESSAGES.signInAgain("codex"));
    expect(requests).toBe(1);

    // Signing in again clears it.
    signInChatGptForTest("codex", store, { access_token: "fresh-access", refresh_token: "fresh-refresh" });
    expect(getCodexAuthStatus("codex", store).status).toBe("authenticated");
    expect(getCodexAuthProfile("codex", store)?.refreshRejected).toBeUndefined();
  });
}

test("a refusal of an old session does not mark a sign-in made meanwhile", async () => {
  const store = expiredStore();
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const pending = resolveCodexAccess("codex", store, { httpClient: { async fetch() {
    started.resolve();
    await released.promise;
    return new Response("invalid_grant", { status: 400 });
  } } });
  await started.promise;
  signInChatGptForTest("codex", store, { access_token: "login-access", refresh_token: "login-refresh" });
  released.resolve();
  await expect(pending).rejects.toThrow(CODEX_AUTH_MESSAGES.signInAgain("codex"));
  expect(getCodexAuthProfile("codex", store)).toMatchObject({ access: "login-access", refresh: "login-refresh" });
  expect(getCodexAuthProfile("codex", store)?.refreshRejected).toBeUndefined();
  expect(getCodexAuthStatus("codex", store).status).toBe("authenticated");
});

for (const action of ["sign-out", "sign-in", "sign-in to another client"] as const) {
  test(`a late refresh cannot overwrite a concurrent ${action}`, async () => {
    const store = expiredStore();
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const pending = resolveCodexAccess("codex", store, {
      httpClient: { async fetch() {
        started.resolve();
        await released.promise;
        return Response.json({ access_token: "late-access", refresh_token: "late-refresh" });
      } }
    });
    await started.promise;
    if (action === "sign-out") deleteCodexAuthProfile("codex", store);
    else signInChatGptForTest("codex", store, { access_token: "login-access", refresh_token: "login-refresh" },
      action === "sign-in" ? {} : { oauthClient: "app_other_client", subject: "user-other" });
    released.resolve();
    if (action === "sign-out") {
      await expect(pending).rejects.toThrow(CODEX_AUTH_MESSAGES.changedDuringRefresh);
      expect(getCodexAuthProfile("codex", store)).toBeNull();
    } else if (action === "sign-in") {
      // The same client's new tokens are what the caller wanted.
      expect((await pending).access).toBe("login-access");
      expect(getCodexAuthProfile("codex", store)?.refresh).toBe("login-refresh");
    } else {
      await expect(pending).rejects.toThrow(CODEX_AUTH_MESSAGES.changedDuringRefresh);
      expect(getCodexAuthProfile("codex", store)).toMatchObject({ oauthClient: "app_other_client", access: "login-access", refresh: "login-refresh" });
    }
  });
}

test("saving a profile without any refresh token fails", () => {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  expect(() => saveCodexProfile("codex", { oauthClient: "app_one", subject: "user-1", tokens: { access_token: "a" } }, store))
    .toThrow(/refresh token/);
  expect(getCodexAuthProfile("codex", store)).toBeNull();
});

const neverHttp: HttpClient = {
  async fetch() { throw new Error("fetch must not be called"); }
};

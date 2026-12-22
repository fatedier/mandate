import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { generateText } from "ai";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import { createAiSdkLanguageModel } from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { API_ROUTES } from "../src/shared/api-contracts.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";
import { tempDir } from "./helpers/temp.js";
import {
  type CindyAuthStoreFile,
  CINDY_AUTH_MESSAGES,
  deleteCindyAuthProfile,
  ensureCindyByokCredentials,
  ensureCindyGatewayCredentials,
  getCindyAuthProfile,
  getCindyAuthStatus,
  resolveCindyAccess,
  saveCindyAuthProfile,
  warmCindyModelApis
} from "../src/server/modules/cindy/cindy-auth-store.js";
import {
  discoverCindySsoOrg,
  fetchCindyAuthProviders,
  fetchCindyBalance,
  fetchCindyModels
} from "../src/server/modules/cindy/cindy-api.js";
import {
  cancelCindyBrowserLogin,
  completeCindySelectAccount,
  getCindyBrowserLoginStatus,
  handleCindySsoVerification,
  signOutCindy,
  startCindyBrowserLogin,
  verifyCindyPhoneLogin
} from "../src/server/modules/cindy/cindy-login.js";
import {
  CINDY_PLACEHOLDER_ORIGIN,
  createCindyGatewayFetch
} from "../src/server/modules/cindy/cindy-fetch.js";
import {
  cindyModelApi,
  replaceCindyModelApis
} from "../src/server/config/cindy-model-apis.js";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { buildSettingsConfigPayload } from "../src/server/modules/settings/settings-payload.js";
import { MandateStore } from "../src/server/app/store.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { reviewKind } from "../src/server/modules/tool-review/gate.js";
import { migrateDataDirToSqlite } from "../src/server/app/migrate-config-to-sqlite.js";
import { loadConfig, type Config } from "../src/server/config.js";
import { resolveModelSelection } from "../src/server/config/model-resolution.js";
import { applySingleProviderPatch } from "../src/server/modules/settings/config-section-patches.js";
import { agentProviderConfigFromResolved } from "../src/server/runtime/agent-provider-config.js";

function makeJwt(expSecondsFromNow: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

function makePersonalProfile(overrides: Partial<Parameters<typeof saveCindyAuthProfile>[1]> = {}) {
  return {
    realm: "cn" as const,
    deviceId: "dev-test-1",
    accessToken: makeJwt(3600),
    refreshToken: "refresh-token-1",
    membership: {
      id: "mem_personal_1",
      kind: "personal" as const,
      displayName: "Alex",
      email: "alex@example.test"
    },
    ...overrides
  };
}

function makeOrgProfile(overrides: Partial<Parameters<typeof saveCindyAuthProfile>[1]> = {}) {
  return {
    realm: "global" as const,
    deviceId: "dev-org-1",
    accessToken: makeJwt(3600),
    refreshToken: "refresh-token-org",
    membership: {
      id: "mem_org_1",
      kind: "org" as const,
      displayName: "Sam",
      email: "sam@acme.example.test",
      orgId: "org_acme",
      orgName: "Acme Corp"
    },
    ...overrides
  };
}

describe("cindy-auth-store", () => {
  test("saves profile with 0600 permissions and warms model APIs on startup", () => {
    replaceCindyModelApis("cindy-main", null);
    const dir = tempDir("md-cindy-auth-");
    saveCindyAuthProfile(
      "cindy-main",
      makePersonalProfile({
        gatewayEndpoint: "https://gateway.cindy.com.cn/",
        gatewayApiKey: "ck_live_1",
        accountTier: "pro",
        modelApis: {
          "claude-sonnet-4-6": "messages",
          "gpt-5": "responses",
          "custom-responses-model": "responses"
        }
      }),
      dir
    );

    const authPath = path.join(dir, "cindy-auth.json");
    expect(fs.existsSync(authPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(authPath).mode & 0o777).toBe(0o600);
    }

    const status = getCindyAuthStatus("cindy-main", dir);
    expect(status).toEqual({
      status: "authenticated",
      configured: true,
      realm: "cn",
      kind: "personal",
      displayName: "Alex",
      email: "alex@example.test",
      accountTier: "pro"
    });

    // Simulate cold restart: clear in-memory API map and warm from disk.
    replaceCindyModelApis("cindy-main", null);
    expect(cindyModelApi("cindy-main", "custom-responses-model")).toBe("chat");
    warmCindyModelApis(dir);
    expect(cindyModelApi("cindy-main", "claude-sonnet-4-6")).toBe("messages");
    expect(cindyModelApi("cindy-main", "gpt-5")).toBe("responses");
    expect(cindyModelApi("cindy-main", "custom-responses-model")).toBe("responses");

    // Re-signing in with a fresh profile that has no modelApis clears stale in-memory overrides.
    saveCindyAuthProfile("cindy-main", makePersonalProfile(), dir);
    expect(cindyModelApi("cindy-main", "custom-responses-model")).toBe("chat");

    deleteCindyAuthProfile("cindy-main", dir);
    expect(getCindyAuthProfile("cindy-main", dir)).toBeNull();
    expect(getCindyAuthStatus("cindy-main", dir)).toEqual({ status: "missing", configured: false });
  });

  test("single-flights reactive access token refresh and marks refreshRejected on 401", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    const oldAccess = makeJwt(-60);
    saveCindyAuthProfile("cindy", makePersonalProfile({ accessToken: oldAccess }), store);

    let refreshCalls = 0;
    const newAccess = makeJwt(3600);
    const httpClient: HttpClient = {
      async fetch(input) {
        expect(String(input)).toBe("https://auth.cindy.com.cn/api/auth/refresh");
        refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return Response.json({ accessToken: newAccess, refreshToken: "refresh-rotated" });
      }
    };

    const [a, b] = await Promise.all([
      resolveCindyAccess("cindy", store, { httpClient, rejectedAccessToken: oldAccess }),
      resolveCindyAccess("cindy", store, { httpClient, rejectedAccessToken: oldAccess })
    ]);
    expect(refreshCalls).toBe(1);
    expect(a.accessToken).toBe(newAccess);
    expect(b.accessToken).toBe(newAccess);
    expect(getCindyAuthProfile("cindy", store)?.refreshToken).toBe("refresh-rotated");

    // Rejected refresh transitions status to reauth.
    const expiredAccess = makeJwt(-60);
    saveCindyAuthProfile("cindy", makePersonalProfile({ accessToken: expiredAccess }), store);
    const rejectingHttp: HttpClient = {
      async fetch() {
        return Response.json({ error: "refresh revoked" }, { status: 401 });
      }
    };
    await expect(
      resolveCindyAccess("cindy", store, { httpClient: rejectingHttp, rejectedAccessToken: expiredAccess })
    ).rejects.toThrow(CINDY_AUTH_MESSAGES.signInAgain("cindy"));
    expect(getCindyAuthStatus("cindy", store).status).toBe("reauth");
    expect(getCindyAuthStatus("cindy", store).configured).toBe(false);
  });

  test("single-flights gateway credential provisioning and normalizes endpoint", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy", makePersonalProfile(), store);

    let credCalls = 0;
    const httpClient: HttpClient = {
      async fetch(input) {
        expect(String(input)).toBe("https://model-access.cindy.com.cn/api/model-access/credentials");
        credCalls += 1;
        return Response.json({
          endpoint: "https://gw.cindy.com.cn/v1/",
          apiKey: "ck_gw_123"
        });
      }
    };

    const [first, second] = await Promise.all([
      ensureCindyGatewayCredentials("cindy", store, { httpClient }),
      ensureCindyGatewayCredentials("cindy", store, { httpClient })
    ]);
    expect(credCalls).toBe(1);
    expect(first).toMatchObject({ endpoint: "https://gw.cindy.com.cn", apiKey: "ck_gw_123" });
    expect(second).toMatchObject({ endpoint: "https://gw.cindy.com.cn", apiKey: "ck_gw_123" });
  });

  test("rejects stale in-flight gateway credentials when another account signs in concurrently", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy", makePersonalProfile({ deviceId: "dev-A" }), store);

    let releaseA: () => void = () => {};
    const waitA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const httpClient: HttpClient = {
      async fetch() {
        await waitA;
        return Response.json({ endpoint: "https://gw-account-a.cindy.com.cn", apiKey: "ck_account_a" });
      }
    };

    const inFlightA = ensureCindyGatewayCredentials("cindy", store, { httpClient });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // User signs out of A and signs into B while A's request is still in flight.
    saveCindyAuthProfile(
      "cindy",
      makeOrgProfile({
        deviceId: "dev-B",
        gatewayEndpoint: "https://gw-account-b.cindy.app",
        gatewayApiKey: "ck_account_b"
      }),
      store
    );
    releaseA();

    await expect(inFlightA).rejects.toThrow(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    const current = getCindyAuthProfile("cindy", store);
    expect(current?.membership.id).toBe("mem_org_1");
    expect(current?.gatewayEndpoint).toBe("https://gw-account-b.cindy.app");
    expect(current?.gatewayApiKey).toBe("ck_account_b");
  });

  test("rejects stale refresh result when the same account signs out and back in concurrently", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    const oldAccess = makeJwt(-60);
    saveCindyAuthProfile(
      "cindy",
      makePersonalProfile({ accessToken: oldAccess, refreshToken: "rt-old", deviceId: "dev-1" }),
      store
    );

    let releaseRefresh: () => void = () => {};
    const waitRefresh = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const httpClient: HttpClient = {
      async fetch() {
        await waitRefresh;
        return Response.json({ accessToken: makeJwt(3600), refreshToken: "rt-stale-rotated" });
      }
    };

    const inFlightRefresh = resolveCindyAccess("cindy", store, {
      httpClient,
      rejectedAccessToken: oldAccess
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // User signs out and signs back into the exact same personal account before refresh returns.
    const freshAccess = makeJwt(7200);
    saveCindyAuthProfile(
      "cindy",
      makePersonalProfile({ accessToken: freshAccess, refreshToken: "rt-new", deviceId: "dev-2" }),
      store
    );
    releaseRefresh();

    await expect(inFlightRefresh).rejects.toThrow(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    const current = getCindyAuthProfile("cindy", store);
    expect(current?.accessToken).toBe(freshAccess);
    expect(current?.refreshToken).toBe("rt-new");
    expect(current?.deviceId).toBe("dev-2");
  });

  test("times out stalled shared gateway credential sync and lets subsequent calls recover", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-timeout", makePersonalProfile(), store);

    let attempt = 0;
    const httpClient: HttpClient = {
      async fetch() {
        attempt += 1;
        if (attempt === 1) {
          // Headers resolve immediately, but response body stalls indefinitely.
          return {
            status: 200,
            ok: true,
            json: () => new Promise(() => {})
          } as unknown as Response;
        }
        return Response.json({ endpoint: "https://gw-recovered.cindy.com.cn", apiKey: "ck_recovered" });
      }
    };

    await expect(
      ensureCindyGatewayCredentials("cindy-timeout", store, { httpClient, timeoutMs: 20 })
    ).rejects.toThrow(/timed out/i);

    const recovered = await ensureCindyGatewayCredentials("cindy-timeout", store, { httpClient, timeoutMs: 200 });
    expect(recovered).toMatchObject({
      endpoint: "https://gw-recovered.cindy.com.cn",
      apiKey: "ck_recovered"
    });
  });

  test("rejects credential provisioning if account B replaces account A before 401 recovery", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-swap", makePersonalProfile({ deviceId: "dev-A", accessToken: "token-a" }), store);

    let credsCalls = 0;
    const httpClient: HttpClient = {
      async fetch() {
        credsCalls += 1;
        // Account B replaces account A before 401 triggers resolveCindyAccess.
        saveCindyAuthProfile("cindy-swap", makeOrgProfile({ deviceId: "dev-B", accessToken: "token-b" }), store);
        return new Response("unauthorized", { status: 401 });
      }
    };

    await expect(ensureCindyGatewayCredentials("cindy-swap", store, { httpClient })).rejects.toThrow(
      CINDY_AUTH_MESSAGES.changedDuringRefresh
    );
    expect(credsCalls).toBe(1);
    expect(getCindyAuthProfile("cindy-swap", store)?.gatewayApiKey).toBeUndefined();
  });
});

describe("cindy-fetch and model resolution", () => {
  test("rewrites placeholder origin to live gateway, injects protocol auth, and retries once on 401", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy",
      makePersonalProfile({
        gatewayEndpoint: "https://gw-old.cindy.com.cn",
        gatewayApiKey: "ck_old"
      }),
      store
    );

    const seen: Array<{ url: string; auth: string | null; googKey: string | null }> = [];
    const httpClient: HttpClient = {
      async fetch(input, init) {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === "https://model-access.cindy.com.cn/api/model-access/credentials") {
          return Response.json({ endpoint: "https://gw-new.cindy.com.cn", apiKey: "ck_new" });
        }
        seen.push({
          url,
          auth: headers.get("authorization"),
          googKey: headers.get("x-goog-api-key")
        });
        if (headers.get("authorization") === "Bearer ck_old") {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({ ok: true });
      }
    };

    const gatewayFetch = createCindyGatewayFetch({
      providerName: "cindy",
      baseFetch: httpClient.fetch,
      authStore: store
    });
    const res = await gatewayFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "dummy" },
      body: JSON.stringify({ model: "claude-sonnet-4-6" })
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      { url: "https://gw-old.cindy.com.cn/v1/messages", auth: "Bearer ck_old", googKey: null },
      { url: "https://gw-new.cindy.com.cn/v1/messages", auth: "Bearer ck_new", googKey: null }
    ]);

    // Google mode injects x-goog-api-key alongside Bearer auth.
    const googleFetch = createCindyGatewayFetch({
      providerName: "cindy",
      googleKeyHeader: true,
      baseFetch: httpClient.fetch,
      authStore: store
    });
    const gRes = await googleFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: "POST"
    });
    expect(gRes.status).toBe(200);
    expect(seen.at(-1)).toEqual({
      url: "https://gw-new.cindy.com.cn/v1beta/models/gemini-2.5-pro:generateContent",
      auth: "Bearer ck_new",
      googKey: "ck_new"
    });
  });

  test("refuses cross-account replay, honors caller abort during credential wait, and propagates replay errors", async () => {
    // 1. Refuse cross-account replay on 401 after switching to account B.
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy",
      makePersonalProfile({
        deviceId: "dev-A",
        gatewayEndpoint: "https://gw-a.cindy.com.cn",
        gatewayApiKey: "ck_a"
      }),
      store
    );
    const urls: string[] = [];
    const switchHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        urls.push(url);
        if (url === "https://gw-a.cindy.com.cn/v1/messages") {
          // Account B replaces account A before 401 recovery runs.
          saveCindyAuthProfile(
            "cindy",
            makeOrgProfile({
              deviceId: "dev-B",
              gatewayEndpoint: "https://gw-b.cindy.app",
              gatewayApiKey: "ck_b"
            }),
            store
          );
          return new Response("expired-a", { status: 401 });
        }
        return Response.json({ ok: true });
      }
    };
    const fetchSwitch = createCindyGatewayFetch({
      providerName: "cindy",
      baseFetch: switchHttp.fetch,
      authStore: store
    });
    const switchRes = await fetchSwitch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" });
    expect(switchRes.status).toBe(401);
    expect(await switchRes.text()).toBe("expired-a");
    expect(urls).toEqual(["https://gw-a.cindy.com.cn/v1/messages"]);

    // 2. Caller abort settles immediately during stalled credential wait.
    const stallStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-stall", makePersonalProfile(), stallStore);
    let releaseCreds: () => void = () => {};
    const credsWait = new Promise<void>((resolve) => {
      releaseCreds = resolve;
    });
    const stallHttp: HttpClient = {
      async fetch(input) {
        if (String(input).endsWith("/api/model-access/credentials")) {
          await credsWait;
          return Response.json({ endpoint: "https://gw-stall.cindy.com.cn", apiKey: "ck_stall" });
        }
        return Response.json({ ok: true });
      }
    };
    const fetchStall = createCindyGatewayFetch({
      providerName: "cindy-stall",
      baseFetch: stallHttp.fetch,
      authStore: stallStore
    });
    const ac = new AbortController();
    const abortedReq = fetchStall(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { signal: ac.signal });
    const siblingReq = fetchStall(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`);
    setTimeout(() => ac.abort(new Error("caller-aborted")), 10);
    await expect(abortedReq).rejects.toThrow("caller-aborted");
    releaseCreds();
    expect((await siblingReq).status).toBe(200);

    // 3. Transport errors from replayed request propagate instead of returning cancelled 401.
    const replayStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-replay",
      makePersonalProfile({ gatewayEndpoint: "https://gw-old.cindy.com.cn", gatewayApiKey: "ck_old" }),
      replayStore
    );
    const replayErrHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.endsWith("/api/model-access/credentials")) {
          return Response.json({ endpoint: "https://gw-new.cindy.com.cn", apiKey: "ck_new" });
        }
        if (url === "https://gw-old.cindy.com.cn/v1/messages") {
          return new Response("unauthorized", { status: 401 });
        }
        throw new Error("replay-network-down");
      }
    };
    const fetchReplay = createCindyGatewayFetch({
      providerName: "cindy-replay",
      baseFetch: replayErrHttp.fetch,
      authStore: replayStore
    });
    await expect(fetchReplay(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" })).rejects.toThrow(
      "replay-network-down"
    );
  });

  test("preserves /v1beta/models/<namespaced-id> for Cindy Gemini models including BYOK namespaces", async () => {
    const providerName = "cindy-gemini-route";
    saveCindyAuthProfile(
      providerName,
      makeOrgProfile({
        gatewayEndpoint: "https://gw.cindy.com.cn",
        gatewayApiKey: "ck_gemini_platform",
        modelApis: {
          "byok-google/gemini-2.5-pro": "gemini"
        },
        byokModelProviders: {
          "byok-google/gemini-2.5-pro": "byok-uuid-google"
        },
        byokCredentials: {
          "byok-uuid-google": {
            endpoint: "https://byok-gw.cindy.com.cn",
            apiKey: "ck_gemini_byok"
          }
        }
      })
    );
    try {
      const seenUrls: string[] = [];
      const seenKeys: Array<{ auth: string | null; googKey: string | null }> = [];
      const stubFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        seenUrls.push(String(input));
        const headers = new Headers(init?.headers);
        seenKeys.push({
          auth: headers.get("authorization"),
          googKey: headers.get("x-goog-api-key")
        });
        return Response.json({
          candidates: [{ content: { parts: [{ text: "ok" }], role: "model" }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
        });
      }) as typeof fetch;

      const model = createAiSdkLanguageModel({
        provider: "google",
        providerType: "cindy",
        providerName,
        model: "byok-google/gemini-2.5-pro",
        apiKey: "",
        fetch: stubFetch
      })!;
      expect(typeof model === "object" ? model.modelId : null).toBe("byok-google/gemini-2.5-pro");
      await generateText({ model, prompt: "hi", maxRetries: 0 });
      expect(seenUrls).toEqual([
        "https://byok-gw.cindy.com.cn/v1beta/models/byok-google/gemini-2.5-pro:generateContent"
      ]);
      expect(seenKeys).toEqual([
        { auth: "Bearer ck_gemini_byok", googKey: "ck_gemini_byok" }
      ]);

      // Platform namespaced Gemini model uses platform credentials and keeps serviceTier + path intact.
      const tiered = createAiSdkLanguageModel({
        provider: "google",
        providerType: "cindy",
        providerName,
        model: "google/gemini-2.5-pro",
        apiKey: "",
        serviceTier: "priority",
        fetch: stubFetch
      })!;
      expect(typeof tiered === "object" ? tiered.modelId : null).toBe("google/gemini-2.5-pro");
      await generateText({ model: tiered, prompt: "hi", maxRetries: 0 });
      expect(seenUrls.at(-1)).toBe(
        "https://gw.cindy.com.cn/v1beta/models/google/gemini-2.5-pro:generateContent"
      );
      expect(seenKeys.at(-1)).toEqual({
        auth: "Bearer ck_gemini_platform",
        googKey: "ck_gemini_platform"
      });
    } finally {
      deleteCindyAuthProfile(providerName);
    }
  });
});

describe("cindy-api (providers, SSO discovery, models, balance & org quota)", () => {
  test("parses auth providers for CN and Global", async () => {
    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.includes("auth.cindy.com.cn")) {
          return Response.json({
            region: "cn",
            phone: true,
            email: false,
            social: ["wechat", "apple"]
          });
        }
        return Response.json({
          region: "global",
          phone: false,
          email: true,
          social: ["google", "apple"],
          captcha: { requiredFor: ["email_request_code"] }
        });
      }
    };
    const cn = await fetchCindyAuthProviders("cn", httpClient);
    expect(cn).toEqual({
      region: "cn",
      phone: true,
      email: false,
      social: ["wechat", "apple"],
      emailRequiresCaptcha: false
    });
    const global = await fetchCindyAuthProviders("global", httpClient);
    expect(global).toEqual({
      region: "global",
      phone: false,
      email: true,
      social: ["google", "apple"],
      emailRequiresCaptcha: true
    });
  });

  test("discovers Enterprise SSO across CN + Global and handles unique, missing, ambiguous, and fail-closed errors", async () => {
    // Unique match in Global.
    const uniqueHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.includes("auth.cindy.com.cn")) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json({
          region: "global",
          orgName: "Acme Corp",
          connections: [{ connectionId: "conn_okta", protocol: "oidc", connectionName: "Okta" }]
        });
      }
    };
    const found = await discoverCindySsoOrg("acme.example.test", uniqueHttp);
    expect(found).toEqual({
      region: "global",
      orgName: "Acme Corp",
      connections: [{ connectionId: "conn_okta", protocol: "oidc", connectionName: "Okta" }]
    });

    // Ambiguous match across both regions.
    const ambiguousHttp: HttpClient = {
      async fetch(input) {
        const isCn = String(input).includes("auth.cindy.com.cn");
        return Response.json({
          region: isCn ? "cn" : "global",
          orgName: "Shared Org",
          connections: [{ connectionId: "conn_1", protocol: "saml", connectionName: "SAML" }]
        });
      }
    };
    await expect(discoverCindySsoOrg("shared", ambiguousHttp)).rejects.toThrow(/both China and Global/i);

    // Fail closed when one region errors and the other is 404.
    const partialFailHttp: HttpClient = {
      async fetch(input) {
        if (String(input).includes("auth.cindy.com.cn")) {
          return new Response("upstream error", { status: 503 });
        }
        return new Response("not found", { status: 404 });
      }
    };
    await expect(discoverCindySsoOrg("acme", partialFailHttp)).rejects.toThrow(/Unable to verify/i);
  });

  test("fetches models (schema v5 + gateway /v1/models), filters unsupported/paid, and caches modelApis + tier", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy", makePersonalProfile({ gatewayApiKey: "gw-1", gatewayEndpoint: "https://llm-api.cindy.com.cn" }), store);

    const seenUrls: string[] = [];
    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        seenUrls.push(url);
        if (url === "https://model-access.cindy.com.cn/api/model-access/models?schemaVersion=5") {
          return Response.json({
            accountTier: "pro",
            models: [
              {
                id: "claude-sonnet-4-6",
                mode: "chat",
                perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["low", "high"] } },
                modalities: { input: ["text", "image"] },
                availability: "available"
              },
              {
                id: "gpt-5",
                mode: "responses",
                nativeApi: "openai-responses",
                modalities: { input: ["text", "image"] },
                efforts: ["medium", "high"],
                availability: "available"
              },
              {
                id: "openai/dall-e-3",
                availability: "requires_payment"
              },
              {
                id: "vendor/judge",
                availability: "requires_payment"
              },
              {
                id: "whisper-1",
                mode: "audio_transcription",
                availability: "available"
              },
              {
                id: "tts-1",
                mode: "audio_speech",
                availability: "available"
              },
              {
                id: "deepseek-chat",
                mode: "chat",
                nativeApi: "openai-chat",
                modalities: { input: ["text"] },
                availability: "available"
              },
              {
                id: "paid-only-model",
                mode: "chat",
                nativeApi: "openai-chat",
                availability: "requires_payment"
              },
              {
                id: "paid-judge-model",
                mode: "evaluation",
                availability: "requires_payment"
              },
              {
                id: "paid-embed-model",
                mode: "embedding",
                availability: "requires_payment"
              },
              {
                id: "text-embedding-3-large",
                mode: "embedding",
                nativeApi: "openai-chat",
                availability: "available"
              },
              {
                id: "dall-e-3",
                mode: "image_generation",
                availability: "available"
              },
              {
                id: "custom-resp-cp",
                mode: "responses",
                modalities: { input: ["text", "image"] },
                efforts: ["high"],
                availability: "available"
              }
            ]
          });
        }
        if (url === "https://llm-api.cindy.com.cn/v1/models") {
          return Response.json({
            data: [
              { id: "claude-sonnet-4-6", mode: "chat" },
              { id: "dall-e-3" },
              { id: "gw-openai/dall-e-3" },
              { id: "paid-only-model", mode: "chat" },
              { id: "paid-judge-model", mode: "evaluation" },
              { id: "paid-embed-model", mode: "embedding" },
              { id: "gateway-paid-only", mode: "chat", availability: "requires_payment" },
              { id: "byok-factory/unauthorized-in-gateway" },
              { id: "gw-factory/claude-sonnet-4-6" },
              { id: "gw-custom/deepseek-chat" },
              { id: "gw-custom/custom-resp-cp" },
              { id: "gw-embeddings/gpt-5" },
              { id: "gw-openai/gpt-6-astra" },
              { id: "gw-openai/text-embedding-3-small" },
              { id: "gateway-only-chat", mode: "chat" },
              { id: "gateway-only-responses", mode: "responses" },
              { id: "typesafe/jev-1.14" },
              { id: "typesafe/jev-1.14", mode: "evaluation" },
              { id: "gw/dup-paid" },
              { id: "gw/dup-paid", availability: "requires_payment" },
              { id: "openai/text-embedding-3-small", mode: "embedding" },
              { id: "bge-reranker", mode: "rerank" },
              { id: "whisper-1", mode: "audio_transcription" },
              { id: "tts-1", mode: "audio_speech" },
              { id: "gpt-4o-realtime", mode: "realtime" }
            ]
          });
        }
        return new Response("not found", { status: 404 });
      }
    };

    const result = await fetchCindyModels("cindy", { httpClient, authStore: store });
    expect(seenUrls).toEqual([
      "https://model-access.cindy.com.cn/api/model-access/models?schemaVersion=5",
      "https://llm-api.cindy.com.cn/v1/models"
    ]);
    expect(result.accountTier).toBe("pro");
    expect(result.modelApisChanged).toBe(true);
    expect(result.models).toEqual([
      {
        id: "claude-sonnet-4-6",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "messages",
        declared: { image: true, reasoning: true }
      },
      {
        id: "gpt-5",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "responses",
        declared: { image: true, reasoning: true }
      },
      {
        id: "deepseek-chat",
        input: ["text"],
        supportsReasoning: false,
        protocol: "chat",
        declared: { image: false, reasoning: false }
      },
      {
        id: "text-embedding-3-large",
        input: ["text"],
        supportsReasoning: false,
        kind: "embedding",
        declared: { image: false, reasoning: false }
      },
      {
        id: "custom-resp-cp",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "responses",
        declared: { image: true, reasoning: true }
      },
      {
        id: "gw-factory/claude-sonnet-4-6",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "messages"
      },
      {
        id: "gw-custom/deepseek-chat",
        input: ["text"],
        supportsReasoning: false,
        protocol: "chat"
      },
      {
        id: "gw-custom/custom-resp-cp",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "responses"
      },
      {
        id: "gw-embeddings/gpt-5",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "responses"
      },
      {
        id: "gw-openai/gpt-6-astra",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "responses"
      },
      {
        id: "gw-openai/text-embedding-3-small",
        input: ["text"],
        supportsReasoning: false,
        kind: "embedding",
        declared: { image: false, reasoning: false }
      },
      {
        id: "gateway-only-chat",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "chat"
      },
      {
        id: "gateway-only-responses",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "responses"
      },
      {
        id: "typesafe/jev-1.14",
        input: ["text"],
        supportsReasoning: false,
        kind: "decision",
        declared: { image: false, reasoning: false }
      },
      {
        id: "openai/text-embedding-3-small",
        input: ["text"],
        supportsReasoning: false,
        kind: "embedding",
        declared: { image: false, reasoning: false }
      }
    ]);
    expect(getCindyAuthProfile("cindy", store)?.modelApis).toEqual({
      "claude-sonnet-4-6": "messages",
      "gpt-5": "responses",
      "deepseek-chat": "chat",
      "custom-resp-cp": "responses",
      "gw-factory/claude-sonnet-4-6": "messages",
      "gw-custom/deepseek-chat": "chat",
      "gw-custom/custom-resp-cp": "responses",
      "gw-embeddings/gpt-5": "responses",
      "gw-openai/gpt-6-astra": "responses",
      "gateway-only-chat": "chat",
      "gateway-only-responses": "responses"
    });
    expect(getCindyAuthProfile("cindy", store)?.accountTier).toBe("pro");
    expect(cindyModelApi("cindy", "deepseek-chat")).toBe("chat");
    expect(cindyModelApi("cindy", "custom-resp-cp")).toBe("responses");
    expect(cindyModelApi("cindy", "gw-custom/custom-resp-cp")).toBe("responses");
    expect(cindyModelApi("cindy", "gw-factory/claude-sonnet-4-6")).toBe("messages");
    expect(cindyModelApi("cindy", "gw-openai/gpt-6-astra")).toBe("responses");
    expect(cindyModelApi("cindy", "gateway-only-responses")).toBe("responses");
  });

  test("fetchCindyModels defaults control-plane chat models with omitted or empty modalities.input to text+image", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy",
      makePersonalProfile({ gatewayApiKey: "gw-1", gatewayEndpoint: "https://llm-api.cindy.com.cn" }),
      store
    );
    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url === "https://model-access.cindy.com.cn/api/model-access/models?schemaVersion=5") {
          return Response.json({
            accountTier: "pro",
            models: [
              {
                id: "omitted-modalities-chat",
                mode: "chat",
                nativeApi: "openai-chat",
                availability: "available"
              },
              {
                id: "empty-modalities-chat",
                mode: "chat",
                nativeApi: "openai-chat",
                modalities: { input: [] },
                availability: "available"
              },
              {
                id: "explicit-text-only-chat",
                mode: "chat",
                nativeApi: "openai-chat",
                modalities: { input: ["text"] },
                availability: "available"
              }
            ]
          });
        }
        if (url === "https://llm-api.cindy.com.cn/v1/models") {
          return Response.json({ data: [] });
        }
        return Response.json({}, { status: 404 });
      }
    };

    const result = await fetchCindyModels("cindy", { authStore: store, httpClient });
    expect(result.models).toEqual([
      {
        id: "omitted-modalities-chat",
        input: ["text", "image"],
        supportsReasoning: false,
        protocol: "chat",
        declared: { reasoning: false }
      },
      {
        id: "empty-modalities-chat",
        input: ["text", "image"],
        supportsReasoning: false,
        protocol: "chat",
        declared: { reasoning: false }
      },
      {
        id: "explicit-text-only-chat",
        input: ["text"],
        supportsReasoning: false,
        protocol: "chat",
        declared: { image: false, reasoning: false }
      }
    ]);
  });

  test("fetchCindyModels handles gateway bare-name conflicts, explicit metadata, and soft-degrade API preservation", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy",
      makePersonalProfile({
        gatewayApiKey: "gw-1",
        gatewayEndpoint: "https://llm-api.cindy.com.cn",
        modelApis: {
          "gw-google/gemini-2.5-pro": "gemini",
          "paid-only-model": "responses"
        }
      }),
      store
    );

    let failGateway = false;
    let omitGeminiBase = false;
    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.includes("/api/model-access/models")) {
          return Response.json({
            accountTier: "pro",
            models: [
              ...(omitGeminiBase ? [] : [
                {
                  id: "google/gemini-2.5-pro",
                  mode: "chat",
                  nativeApi: "google-generative-ai",
                  modalities: { input: ["text", "image"] },
                  efforts: ["medium"],
                  availability: "requires_payment"
                },
                {
                  id: "vendor-b/gemini-2.5-pro",
                  mode: "chat",
                  availability: "requires_payment"
                }
              ]),
              {
                id: "openai/text-embedding-3-small",
                modalities: { input: ["text"], output: ["embedding"] },
                availability: "requires_payment"
              },
              {
                id: "vendor/image-embed",
                modalities: { input: ["image"], output: ["embedding"] },
                availability: "available"
              },
              {
                id: "vendor/text-embedding-3-large",
                modalities: { input: ["text"] },
                efforts: [],
                availability: "requires_payment"
              },
              {
                id: "openai/text-embedding-ada-002",
                modalities: { input: ["text"] },
                efforts: [],
                availability: "available"
              },
              {
                id: "openai/dall-e-3",
                availability: "requires_payment"
              },
              {
                id: "vendor/judge",
                availability: "requires_payment"
              },
              {
                id: "whisper-1",
                mode: "audio_transcription",
                availability: "available"
              },
              {
                id: "tts-1",
                mode: "audio_speech",
                availability: "available"
              },
              {
                id: "deepseek-chat",
                mode: "chat",
                nativeApi: "openai-chat",
                modalities: { input: ["text"] },
                availability: "available"
              },
              {
                id: "vendor-a/shared-model",
                mode: "chat",
                nativeApi: "openai-responses",
                modalities: { input: ["text", "image"] },
                efforts: ["high"],
                availability: "available"
              },
              {
                id: "vendor-b/shared-model",
                mode: "chat",
                nativeApi: "openai-chat",
                modalities: { input: ["text"] },
                availability: "available"
              },
              {
                id: "paid-only-model",
                mode: "chat",
                nativeApi: "openai-chat",
                availability: "requires_payment"
              }
            ]
          });
        }
        if (failGateway) return new Response("gateway unavailable", { status: 503 });
        return Response.json({
          data: [
            { id: "gw-google/gemini-2.5-pro" },
            { id: "gw-openai/text-embedding-3-small" },
            { id: "gw/image-embed" },
            {
              id: "gw-vendor/text-embedding-3-large",
              supported_parameters: ["dimensions", "encoding_format"]
            },
            { id: "gw/text-embedding-ada-002" },
            { id: "openai/dall-e-3", mode: "image_generation", availability: "requires_payment" },
            { id: "gw/dall-e-3" },
            { id: "vendor/judge", mode: "evaluation" },
            { id: "gw/judge" },
            { id: "gw/whisper-1", supported_parameters: ["temperature"] },
            { id: "gw/tts-1", supported_parameters: ["response_format"] },
            { id: "gw-textout/whisper-1", architecture: { output_modalities: ["text"] } },
            { id: "gw/gpt-4o-mini-transcribe", architecture: { output_modalities: ["text"] } },
            { id: "gw-openai/gpt-image-1" },
            { id: "gw-openai/gpt-4o-realtime-preview" },
            { id: "gw-openai/omni-moderation-latest" },
            {
              id: "gw/deepseek-chat",
              supported_parameters: ["temperature"]
            },
            {
              id: "gw/text-embedding-helper-chat",
              perAgent: { pi: { wireProtocol: "openai-responses", efforts: ["medium"] } }
            },
            {
              id: "gw/text-embedding-helper-params",
              perAgent: { pi: { efforts: ["high"] } },
              supported_parameters: ["reasoning_effort", "tools"]
            },
            {
              id: "gw/text-embedding-helper",
              architecture: { input_modalities: ["text"], output_modalities: ["text"] }
            },
            { id: "gw-custom/shared-model" },
            {
              id: "gw-explicit/text-only-no-reason",
              architecture: { input_modalities: ["text"] },
              supported_parameters: ["temperature"]
            },
            {
              id: "gw-explicit/embed-via-modality",
              modalities: { output: [] }
            },
            {
              id: "gw-explicit/embed-via-modality",
              modalities: { output: ["embedding"] }
            },
            {
              id: "gw-explicit/image-only-output",
              architecture: { output_modalities: ["image"] }
            },
            {
              id: "gw-explicit/audio-only-output",
              modalities: { output: ["audio"] }
            },
            {
              id: "gw-explicit/audio-in-text-out",
              modalities: { input: [] },
              architecture: { input_modalities: ["audio"], output_modalities: ["text"] }
            },
            {
              id: "gw-explicit/image-only-embed",
              architecture: { input_modalities: ["image"], output_modalities: ["embedding"] }
            },
            {
              id: "gw-explicit/image-only-mode-embed",
              mode: "embedding",
              architecture: { input_modalities: ["image"] }
            }
          ]
        });
      }
    };

    const okResult = await fetchCindyModels("cindy", { httpClient, authStore: store });
    // Payment-gated base model is excluded, yet its gateway alias still inherits gemini protocol
    // even alongside a second stub that omits wire protocol metadata. In Settings catalog items,
    // native gemini falls back to "messages".
    expect(okResult.models.find((m) => m.id === "google/gemini-2.5-pro")).toBeUndefined();
    expect(cindyModelApi("cindy", "gw-google/gemini-2.5-pro")).toBe("gemini");
    expect(okResult.models.find((m) => m.id === "gw-google/gemini-2.5-pro")?.protocol).toBe("messages");
    // Paid stubs with `output: ["embedding"]` or `input: ["text"]` alone do not suppress embedding classification.
    expect(okResult.models.find((m) => m.id === "gw-openai/text-embedding-3-small")).toEqual({
      id: "gw-openai/text-embedding-3-small",
      input: ["text"],
      supportsReasoning: false,
      kind: "embedding",
      declared: { image: false, reasoning: false }
    });
    expect(okResult.models.find((m) => m.id === "gw-vendor/text-embedding-3-large")).toEqual({
      id: "gw-vendor/text-embedding-3-large",
      input: ["text"],
      supportsReasoning: false,
      kind: "embedding",
      declared: { image: false, reasoning: false }
    });
    expect(okResult.models.find((m) => m.id === "gw/text-embedding-ada-002")).toEqual({
      id: "gw/text-embedding-ada-002",
      input: ["text"],
      supportsReasoning: false,
      kind: "embedding",
      declared: { image: false, reasoning: false }
    });
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-openai/text-embedding-3-small"]).toBeUndefined();
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-vendor/text-embedding-3-large"]).toBeUndefined();
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw/text-embedding-ada-002"]).toBeUndefined();
    // Excluded / payment-gated gateway base models still inform mode-less gateway aliases.
    expect(okResult.models.find((m) => m.id === "openai/dall-e-3")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw/dall-e-3")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "vendor/judge")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw/judge")).toEqual({
      id: "gw/judge",
      input: ["text"],
      supportsReasoning: false,
      kind: "decision",
      declared: { image: false, reasoning: false }
    });
    // Shared non-chat parameters (`temperature`, `response_format`) and text-only output
    // do not override unsupported templates, and recognizable non-chat IDs are filtered out.
    expect(okResult.models.find((m) => m.id === "gw/whisper-1")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw/tts-1")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw-textout/whisper-1")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw/gpt-4o-mini-transcribe")).toBeUndefined();
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw/gpt-4o-mini-transcribe"]).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw-openai/gpt-image-1")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw-openai/gpt-4o-realtime-preview")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw-openai/omni-moderation-latest")).toBeUndefined();
    // Inherited `image: false` stays aligned with partial explicit `reasoning: false` declaration for editor reset.
    expect(okResult.models.find((m) => m.id === "gw/deepseek-chat")).toEqual({
      id: "gw/deepseek-chat",
      input: ["text"],
      supportsReasoning: false,
      protocol: "chat",
      declared: { image: false, reasoning: false }
    });
    // Non-text control-plane embeddings are excluded along with their mode-less aliases.
    expect(okResult.models.find((m) => m.id === "vendor/image-embed")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw/image-embed")).toBeUndefined();
    // Explicit gateway wireProtocol or positive chat capabilities take precedence over embedding name inference.
    expect(okResult.models.find((m) => m.id === "gw/text-embedding-helper-chat")).toEqual({
      id: "gw/text-embedding-helper-chat",
      input: ["text", "image"],
      supportsReasoning: true,
      protocol: "responses",
      declared: { reasoning: true }
    });
    expect(cindyModelApi("cindy", "gw/text-embedding-helper-chat")).toBe("responses");
    expect(okResult.models.find((m) => m.id === "gw/text-embedding-helper-params")).toEqual({
      id: "gw/text-embedding-helper-params",
      input: ["text", "image"],
      supportsReasoning: true,
      protocol: "chat",
      declared: { reasoning: true }
    });
    expect(cindyModelApi("cindy", "gw/text-embedding-helper-params")).toBe("chat");
    // Explicit text output modality prevents name-based embedding inference.
    expect(okResult.models.find((m) => m.id === "gw/text-embedding-helper")).toEqual({
      id: "gw/text-embedding-helper",
      input: ["text"],
      supportsReasoning: true,
      protocol: "chat",
      declared: { image: false }
    });
    expect(cindyModelApi("cindy", "gw/text-embedding-helper")).toBe("chat");
    // Conflicting control-plane bare-name templates fall back safely to defaults + fallbackCindyModelApi.
    expect(okResult.models.find((m) => m.id === "gw-custom/shared-model")).toEqual({
      id: "gw-custom/shared-model",
      input: ["text", "image"],
      supportsReasoning: true,
      protocol: "chat"
    });
    expect(cindyModelApi("cindy", "gw-custom/shared-model")).toBe("chat");
    // Explicit gateway capabilities set `declared`.
    expect(okResult.models.find((m) => m.id === "gw-explicit/text-only-no-reason")).toEqual({
      id: "gw-explicit/text-only-no-reason",
      input: ["text"],
      supportsReasoning: false,
      protocol: "chat",
      declared: { image: false, reasoning: false }
    });
    // Output modality embedding classification (empty `modalities.output` falls back to `architecture.output_modalities`).
    expect(okResult.models.find((m) => m.id === "gw-explicit/embed-via-modality")).toEqual({
      id: "gw-explicit/embed-via-modality",
      input: ["text"],
      supportsReasoning: false,
      kind: "embedding",
      declared: { image: false, reasoning: false }
    });
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-explicit/embed-via-modality"]).toBeUndefined();
    // Non-text input or output modalities (including image-only embeddings and empty `modalities.input` fallback) are excluded.
    expect(okResult.models.find((m) => m.id === "gw-explicit/image-only-output")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw-explicit/audio-only-output")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw-explicit/audio-in-text-out")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw-explicit/image-only-embed")).toBeUndefined();
    expect(okResult.models.find((m) => m.id === "gw-explicit/image-only-mode-embed")).toBeUndefined();
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-explicit/image-only-output"]).toBeUndefined();
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-explicit/audio-only-output"]).toBeUndefined();
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-explicit/audio-in-text-out"]).toBeUndefined();
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-explicit/image-only-embed"]).toBeUndefined();
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-explicit/image-only-mode-embed"]).toBeUndefined();

    // Soft-degrade preserves previously resolved gateway-only wire APIs even if the
    // base model disappears from control plane, while still excluding paid control-plane IDs.
    failGateway = true;
    omitGeminiBase = true;
    const degraded = await fetchCindyModels("cindy", { httpClient, authStore: store });
    expect(degraded.models.map((m) => m.id)).toEqual([
      "openai/text-embedding-ada-002",
      "deepseek-chat",
      "vendor-a/shared-model",
      "vendor-b/shared-model"
    ]);
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["gw-google/gemini-2.5-pro"]).toBe("gemini");
    expect(cindyModelApi("cindy", "gw-google/gemini-2.5-pro")).toBe("gemini");
    expect(getCindyAuthProfile("cindy", store)?.modelApis?.["paid-only-model"]).toBeUndefined();
  });

  test("fetchCindyModels preserves compatible gateway rows when B finishes control plane after A already committed gateway and B gets 503", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-overlap-b-after-a",
      makePersonalProfile({ gatewayApiKey: "gw-1", gatewayEndpoint: "https://llm-api.cindy.com.cn" }),
      store
    );

    let markBAtControlPlane: () => void = () => {};
    const bAtControlPlane = new Promise<void>((resolve) => {
      markBAtControlPlane = resolve;
    });
    let releaseBControlPlane: () => void = () => {};
    const waitBControlPlane = new Promise<void>((resolve) => {
      releaseBControlPlane = resolve;
    });

    let cpCall = 0;
    let gwCall = 0;
    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.includes("/api/model-access/models")) {
          cpCall += 1;
          if (cpCall === 2) {
            markBAtControlPlane();
            await waitBControlPlane;
            return Response.json({
              accountTier: "pro",
              models: [{
                id: "alias-model",
                mode: "chat",
                nativeApi: "openai-responses",
                modalities: { input: ["text", "image"] },
                efforts: ["high"],
                availability: "available"
              }]
            });
          }
          return Response.json({
            accountTier: "pro",
            models: [{
              id: "alias-model",
              mode: "chat",
              nativeApi: "openai-chat",
              modalities: { input: ["text"] },
              availability: "available"
            }]
          });
        }
        gwCall += 1;
        if (gwCall === 1) {
          return Response.json({ data: [{ id: "byok/alias-model" }] });
        }
        return new Response("gateway unavailable", { status: 503 });
      }
    };

    const a = fetchCindyModels("cindy-overlap-b-after-a", { httpClient, authStore: store });
    const b = fetchCindyModels("cindy-overlap-b-after-a", { httpClient, authStore: store });
    await bAtControlPlane;
    // A finishes completely (CP + GW 200) while B is still awaiting CP.
    const aResult = await a;
    expect(aResult.models.find((m) => m.id === "byok/alias-model")).toEqual({
      id: "byok/alias-model",
      input: ["text"],
      supportsReasoning: false,
      protocol: "chat"
    });
    expect(cindyModelApi("cindy-overlap-b-after-a", "byok/alias-model")).toBe("chat");

    // B now completes CP with upgraded protocol/capabilities and degrades on GW 503:
    // preserved gateway row is revalidated against B's newer control-plane template.
    releaseBControlPlane();
    const bResult = await b;
    expect(bResult.models.find((m) => m.id === "byok/alias-model")).toEqual({
      id: "byok/alias-model",
      input: ["text", "image"],
      supportsReasoning: true,
      protocol: "responses"
    });
    expect(bResult.modelApisChanged).toBe(true);
    expect(cindyModelApi("cindy-overlap-b-after-a", "byok/alias-model")).toBe("responses");
    expect(getCindyAuthProfile("cindy-overlap-b-after-a", store)?.modelApis).toEqual({
      "alias-model": "responses",
      "byok/alias-model": "responses"
    });
  });

  test("fetchCindyModels soft-degrades when gateway /v1/models fails", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy", makePersonalProfile(), store);

    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.includes("/api/model-access/models")) {
          return Response.json({
            accountTier: "pro",
            models: [{ id: "deepseek-chat", mode: "chat", nativeApi: "openai-chat", availability: "available" }]
          });
        }
        return new Response("gateway unavailable", { status: 503 });
      }
    };

    const result = await fetchCindyModels("cindy", { httpClient, authStore: store });
    expect(result.models.map((m) => m.id)).toEqual(["deepseek-chat"]);
  });

  test("createCindyGatewayFetch preserves Request method/body/headers and replays body on 401 refresh", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy", makePersonalProfile({ gatewayApiKey: "gw-old", gatewayEndpoint: "https://llm-api.cindy.com.cn" }), store);

    const attempts: Array<{ url: string; method: string; auth: string | null; contentType: string | null; body: string }> = [];
    const gwFetch = createCindyGatewayFetch({
      providerName: "cindy",
      authStore: store,
      baseFetch: async (input, init) => {
        const url = String(input);
        if (url === "https://model-access.cindy.com.cn/api/model-access/credentials") {
          return Response.json({ endpoint: "https://llm-api.cindy.com.cn", apiKey: "gw-new" });
        }
        const headers = new Headers(init?.headers);
        const body = init?.body instanceof ArrayBuffer
          ? new TextDecoder().decode(init.body)
          : String(init?.body ?? "");
        attempts.push({
          url,
          method: init?.method ?? "GET",
          auth: headers.get("authorization"),
          contentType: headers.get("content-type"),
          body
        });
        if (headers.get("authorization") === "Bearer gw-old") {
          return new Response("expired", { status: 401 });
        }
        return Response.json({ ok: true });
      }
    });

    const req = new Request(`${CINDY_PLACEHOLDER_ORIGIN}/api/alpha/decisions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "typesafe/jev-1.14", state: "hello" })
    });
    const res = await gwFetch(req);
    expect(res.status).toBe(200);
    expect(attempts).toEqual([
      {
        url: "https://llm-api.cindy.com.cn/api/alpha/decisions",
        method: "POST",
        auth: "Bearer gw-old",
        contentType: "application/json",
        body: JSON.stringify({ model: "typesafe/jev-1.14", state: "hello" })
      },
      {
        url: "https://llm-api.cindy.com.cn/api/alpha/decisions",
        method: "POST",
        auth: "Bearer gw-new",
        contentType: "application/json",
        body: JSON.stringify({ model: "typesafe/jev-1.14", state: "hello" })
      }
    ]);
  });

  test("fetchCindyBalance retries once on transient 5xx/network failure and skips retry on 404/401", async () => {
    // 503 on first attempt recovers on second attempt.
    const orgStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-retry", makeOrgProfile(), orgStore);
    let orgCalls = 0;
    const flakyOrgHttp: HttpClient = {
      async fetch() {
        orgCalls += 1;
        if (orgCalls === 1) return new Response("bad gateway", { status: 503 });
        return Response.json({
          spend: 12,
          maxBudget: 100,
          currency: "USD",
          budgetResetAt: null,
          todaySpend: 2,
          dailyLimitEnabled: true
        });
      }
    };
    const recovered = await fetchCindyBalance("cindy-retry", {
      httpClient: flakyOrgHttp,
      authStore: orgStore,
      retryDelayMs: 0
    });
    expect(orgCalls).toBe(2);
    expect(recovered.kind).toBe("org");

    // Transient thrown network error recovers on retry.
    const personalStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-net", makePersonalProfile(), personalStore);
    let netCalls = 0;
    const flakyNetHttp: HttpClient = {
      async fetch() {
        netCalls += 1;
        if (netCalls === 1) throw new Error("socket hang up");
        return Response.json({
          available: "50",
          planCredits: "50",
          purchasedCredits: "0",
          promotionalCredits: "0"
        });
      }
    };
    const netRecovered = await fetchCindyBalance("cindy-net", {
      httpClient: flakyNetHttp,
      authStore: personalStore,
      retryDelayMs: 0
    });
    expect(netCalls).toBe(2);
    expect(netRecovered.kind).toBe("personal");

    // 404 (unprovisioned balance) is not retried.
    let notFoundCalls = 0;
    const notFoundHttp: HttpClient = {
      async fetch() {
        notFoundCalls += 1;
        return new Response("not found", { status: 404 });
      }
    };
    const unavailable = await fetchCindyBalance("cindy-net", {
      httpClient: notFoundHttp,
      authStore: personalStore,
      retryDelayMs: 0
    });
    expect(notFoundCalls).toBe(1);
    expect(unavailable.kind).toBe("unavailable");

    // Account switch before retry aborts instead of querying or returning another account's balance.
    const switchStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-switch", makeOrgProfile({ membership: { kind: "org", id: "org-a", displayName: "A", orgName: "Org A" } }), switchStore);
    let switchCalls = 0;
    const switchingHttp: HttpClient = {
      async fetch() {
        switchCalls += 1;
        saveCindyAuthProfile("cindy-switch", makePersonalProfile({ membership: { kind: "personal", id: "pers-b", displayName: "B" } }), switchStore);
        return new Response("bad gateway", { status: 503 });
      }
    };
    await expect(
      fetchCindyBalance("cindy-switch", {
        httpClient: switchingHttp,
        authStore: switchStore,
        retryDelayMs: 0
      })
    ).rejects.toThrow(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    expect(switchCalls).toBe(1);
  });
});

describe("cindy-login flows", () => {
  test("completes phone login with select_account intermediate step and syncs models", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    const signedInCallbacks: Array<{ provider: string; models: string[] }> = [];
    const httpClient: HttpClient = {
      async fetch(input, init) {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        if (url === "https://auth.cindy.com.cn/api/auth/phone/verify-code") {
          expect(body.phone).toBe("13800138000");
          return Response.json({
            status: "select_account",
            loginTicket: "ticket_1",
            accounts: [
              { id: "m1", kind: "personal", displayName: "Alex", email: "alex@example.test" },
              { id: "m2", kind: "org", displayName: "Alex (Work)", orgId: "org_1", orgName: "Acme" }
            ]
          });
        }
        if (url === "https://auth.cindy.com.cn/api/auth/select-account") {
          expect(body.loginTicket).toBe("ticket_1");
          expect(body.accountId).toBe("m2");
          return Response.json({
            status: "ok",
            accessToken: makeJwt(3600),
            refreshToken: "rt_org_1",
            membership: { id: "m2", kind: "org", displayName: "Alex (Work)", orgId: "org_1", orgName: "Acme" }
          });
        }
        if (url === "https://model-access.cindy.com.cn/api/model-access/credentials") {
          return Response.json({ endpoint: "https://gw.cindy.com.cn", apiKey: "ck_org_1" });
        }
        if (url.startsWith("https://model-access.cindy.com.cn/api/model-access/models")) {
          return Response.json({
            models: [{ id: "claude-sonnet-4-6", mode: "chat", nativeApi: "anthropic-messages", availability: "available" }]
          });
        }
        return new Response("unexpected", { status: 404 });
      }
    };

    const step1 = await verifyCindyPhoneLogin(
      { providerName: "cindy", realm: "cn", phone: "13800138000", code: "123456" },
      {
        httpClient,
        authStore: store,
        onSignedIn: (provider, models) => {
          signedInCallbacks.push({ provider, models });
        }
      }
    );
    expect(step1.status).toBe("select_account");
    if (step1.status !== "select_account") throw new Error("expected select_account");
    expect(step1.accounts).toHaveLength(2);

    const step2 = await completeCindySelectAccount(step1.sessionId, "m2");
    expect(step2.status).toBe("authenticated");
    if (step2.status !== "authenticated") throw new Error("expected authenticated");
    expect(step2.kind).toBe("org");
    expect(step2.orgName).toBe("Acme");
    expect(step2.models).toEqual(["claude-sonnet-4-6"]);
    expect(signedInCallbacks).toEqual([{ provider: "cindy", models: ["claude-sonnet-4-6"] }]);
  });

  test("completes browser SSO login via hosted callback polling + sso_verification_required + sign out", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    let pollCount = 0;
    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url === "https://auth.cindy.app/api/auth/desktop/callback/poll") {
          pollCount += 1;
          if (pollCount === 1) return Response.json({ status: "pending" });
          return Response.json({ status: "ok", code: "auth_code_1" });
        }
        if (url === "https://auth.cindy.app/api/auth/token") {
          return Response.json({
            status: "sso_verification_required",
            verificationTicket: "vt_1",
            channel: "email",
            targetMasked: "s***@acme.example.test"
          });
        }
        if (url === "https://auth.cindy.app/api/auth/sso/verification/request-code") {
          return Response.json({ ok: true });
        }
        if (url === "https://auth.cindy.app/api/auth/sso/verification/verify") {
          return Response.json({
            status: "ok",
            accessToken: makeJwt(3600),
            refreshToken: "rt_sso",
            membership: { id: "m_sso", kind: "org", displayName: "Sam", orgId: "org_acme", orgName: "Acme" }
          });
        }
        if (url === "https://model-access.cindy.app/api/model-access/credentials") {
          return Response.json({ endpoint: "https://gw.cindy.app", apiKey: "ck_sso" });
        }
        if (url.startsWith("https://model-access.cindy.app/api/model-access/models")) {
          return Response.json({
            models: [{ id: "gpt-5", mode: "responses", nativeApi: "openai-responses", availability: "available" }]
          });
        }
        if (url === "https://auth.cindy.app/api/auth/logout") {
          return Response.json({ ok: true });
        }
        return new Response("unexpected", { status: 404 });
      }
    };

    const started = startCindyBrowserLogin(
      { providerName: "cindy-sso", realm: "global", kind: "sso", providerOrConnectionId: "conn_okta" },
      { httpClient, authStore: store, pollIntervalMs: 5 }
    );
    expect(started.url).toContain("https://auth.cindy.app/api/auth/sso/conn_okta/authorize?");
    expect(started.url).toContain("code_challenge_method=S256");

    let status = getCindyBrowserLoginStatus(started.requestId);
    for (let i = 0; i < 40 && status?.status === "pending"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      status = getCindyBrowserLoginStatus(started.requestId);
    }
    expect(status?.status).toBe("sso_verification");
    if (!status || status.status !== "sso_verification") throw new Error("expected sso_verification");

    const sent = await handleCindySsoVerification(status.sessionId, "send");
    expect(sent).toEqual({ sent: true });

    const verified = await handleCindySsoVerification(status.sessionId, "verify", "654321");
    expect("status" in verified && verified.status).toBe("authenticated");
    expect(getCindyAuthStatus("cindy-sso", store).configured).toBe(true);

    await signOutCindy("cindy-sso", { httpClient, authStore: store });
    expect(getCindyAuthStatus("cindy-sso", store).configured).toBe(false);
  });

  test("cancelling a pending browser login marks it cancelled before commit, and refuses cancel once committed", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    const httpClient: HttpClient = {
      async fetch() {
        return Response.json({ status: "pending" });
      }
    };
    const started = startCindyBrowserLogin(
      { providerName: "cindy-cancel", realm: "cn", kind: "social", providerOrConnectionId: "wechat" },
      { httpClient, authStore: store, pollIntervalMs: 5000 }
    );
    const cancelled = cancelCindyBrowserLogin(started.requestId);
    expect(cancelled).toMatchObject({
      cancelled: true,
      status: { status: "failed", cancelled: true }
    });

    // Once tokens commit and post-login gateway/model sync is in flight, cancel is refused.
    let releaseModels: () => void = () => {};
    let enteredModels = false;
    const waitModels = new Promise<void>((resolve) => {
      releaseModels = resolve;
    });
    const slowSyncHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.endsWith("/api/auth/desktop/callback/poll")) {
          return Response.json({ status: "ok", code: "code_commit" });
        }
        if (url.endsWith("/api/auth/token")) {
          return Response.json({
            status: "ok",
            accessToken: makeJwt(3600),
            refreshToken: "rt_commit",
            membership: { id: "m_commit", kind: "personal", displayName: "Alex" }
          });
        }
        if (url.endsWith("/api/model-access/credentials")) {
          return Response.json({ endpoint: "https://gw.cindy.com.cn", apiKey: "ck_commit" });
        }
        if (url.includes("/api/model-access/models")) {
          enteredModels = true;
          await waitModels;
          return Response.json({
            models: [{ id: "text-only-model", mode: "chat", nativeApi: "openai-chat", modalities: { input: ["text"] }, availability: "available" }]
          });
        }
        return new Response("unexpected", { status: 404 });
      }
    };
    const committing = startCindyBrowserLogin(
      { providerName: "cindy-commit", realm: "cn", kind: "social", providerOrConnectionId: "wechat" },
      { httpClient: slowSyncHttp, authStore: store, pollIntervalMs: 5 }
    );
    for (let i = 0; i < 40 && !enteredModels; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(enteredModels).toBe(true);
    const refused = cancelCindyBrowserLogin(committing.requestId);
    expect(refused).toMatchObject({ cancelled: false, status: { status: "pending" } });
    releaseModels();
    let finalStatus = getCindyBrowserLoginStatus(committing.requestId);
    for (let i = 0; i < 40 && finalStatus?.status === "pending"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      finalStatus = getCindyBrowserLoginStatus(committing.requestId);
    }
    expect(finalStatus).toMatchObject({
      status: "authenticated",
      models: ["text-only-model"],
      modelCapabilities: [{ id: "text-only-model", input: ["text"], supportsReasoning: false }]
    });
  });

  test("bounds post-login credential sync so a stalled gateway endpoint still completes sign-in", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    const stalledSyncHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.endsWith("/api/auth/phone/verify-code")) {
          return Response.json({
            status: "ok",
            accessToken: makeJwt(3600),
            refreshToken: "rt_stall",
            membership: { id: "m_stall", kind: "personal", displayName: "Alex" }
          });
        }
        // Stall credentials endpoint indefinitely.
        return await new Promise<Response>(() => {});
      }
    };

    const result = await verifyCindyPhoneLogin(
      { providerName: "cindy-stalled-sync", realm: "cn", phone: "13800138000", code: "123456" },
      { httpClient: stalledSyncHttp, authStore: store, postLoginSyncTimeoutMs: 25 }
    );
    expect(result.status).toBe("authenticated");
    expect(getCindyAuthStatus("cindy-stalled-sync", store).configured).toBe(true);
  });

  test("expires stalled browser login once the 5-minute deadline passes", () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    const realNow = Date.now;
    let release: (res: Response) => void = () => {};
    const pendingFetch = new Promise<Response>((resolve) => {
      release = resolve;
    });
    try {
      const started = startCindyBrowserLogin(
        { providerName: "cindy-deadline", realm: "cn", kind: "social", providerOrConnectionId: "wechat" },
        { authStore: store, httpClient: { fetch: () => pendingFetch } }
      );
      const future = realNow() + 6 * 60_000;
      Date.now = () => future;
      const status = getCindyBrowserLoginStatus(started.requestId);
      expect(status).toMatchObject({ status: "failed", error: "Cindy sign-in timed out." });
    } finally {
      Date.now = realNow;
      release(Response.json({ status: "pending" }));
    }
  });

  test("bounds best-effort remote logout so a stalled auth endpoint does not block sign-out", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-logout-stall", makePersonalProfile(), store);
    let sawSignal: AbortSignal | null | undefined;
    const stalledLogoutHttp: HttpClient = {
      async fetch(_url, init) {
        sawSignal = init?.signal;
        return await new Promise<Response>(() => {});
      }
    };
    const res = await signOutCindy("cindy-logout-stall", {
      httpClient: stalledLogoutHttp,
      authStore: store,
      timeoutMs: 20
    });
    expect(res).toEqual({ signedOut: true });
    expect(getCindyAuthProfile("cindy-logout-stall", store)).toBeNull();
    expect(sawSignal?.aborted).toBe(true);
  });

  test("advances generation when a newer sign-in starts so an older overlapping response cannot overwrite it", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    let releaseOld: () => void = () => {};
    const waitOld = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const httpClient: HttpClient = {
      async fetch(input, init) {
        const url = String(input);
        if (url.endsWith("/api/auth/phone/verify-code")) {
          const phone = (JSON.parse(String(init?.body)) as { phone: string }).phone;
          if (phone === "old") await waitOld;
          return Response.json({
            status: "ok",
            accessToken: makeJwt(3600),
            refreshToken: `rt_${phone}`,
            membership: { id: `m_${phone}`, kind: "personal", displayName: phone }
          });
        }
        if (url.endsWith("/api/model-access/credentials")) {
          return Response.json({ endpoint: "https://gw.cindy.com.cn", apiKey: "ck_race" });
        }
        if (url.includes("/api/model-access/models")) {
          return Response.json({ models: [] });
        }
        return Response.json({});
      }
    };

    const olderPromise = verifyCindyPhoneLogin(
      { providerName: "cindy-race", realm: "cn", phone: "old", code: "123456" },
      { httpClient, authStore: store }
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const newer = await verifyCindyPhoneLogin(
      { providerName: "cindy-race", realm: "cn", phone: "new", code: "123456" },
      { httpClient, authStore: store }
    );
    expect(newer.status).toBe("authenticated");
    releaseOld();
    const older = await olderPromise;
    expect(older).toMatchObject({ status: "failed", cancelled: true });
    expect(getCindyAuthProfile("cindy-race", store)?.membership.id).toBe("m_new");
  });

  test("returns cancelled if sign-out happens while post-login sync is still in flight", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    let releaseCreds: () => void = () => {};
    let enteredCreds = false;
    const waitCreds = new Promise<void>((resolve) => {
      releaseCreds = resolve;
    });
    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url.endsWith("/api/auth/phone/verify-code")) {
          return Response.json({
            status: "ok",
            accessToken: makeJwt(3600),
            refreshToken: "rt_so",
            membership: { id: "m_so", kind: "personal", displayName: "Alex" }
          });
        }
        if (url.endsWith("/api/model-access/credentials")) {
          enteredCreds = true;
          await waitCreds;
          return Response.json({ endpoint: "https://gw.cindy.com.cn", apiKey: "ck_so" });
        }
        return Response.json({ ok: true });
      }
    };

    const loginPromise = verifyCindyPhoneLogin(
      { providerName: "cindy-so-race", realm: "cn", phone: "13800138000", code: "123456" },
      { httpClient, authStore: store }
    );
    for (let i = 0; i < 40 && !enteredCreds; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(enteredCreds).toBe(true);
    await signOutCindy("cindy-so-race", { httpClient, authStore: store, timeoutMs: 20 });
    releaseCreds();

    const outcome = await loginPromise;
    expect(outcome).toMatchObject({ status: "failed", cancelled: true });
    expect(getCindyAuthStatus("cindy-so-race", store).configured).toBe(false);
  });
});

describe("setup-status and settings-service integration", () => {
  test("tool-call review gate treats cindy-auth.json as a secret file", async () => {
    const dir = tempDir("md-cindy-gate-");
    const verdict = await reviewKind(
      { toolCallId: "tc_1", toolName: "bash", args: { command: `cat ${path.join(dir, "cindy-auth.json")}`, cwd: dir } },
      { kind: "worker", worker: { id: "w1", workingDir: dir }, project: { id: "p1", workingDir: dir } } as never,
      { thread: "worker", registeredRepos: [], workers: { listAllActive: () => [] } as never, dataDir: dir }
    );
    expect(verdict).toEqual({ kind: "review", fastPath: "secret-path" });
  });

  test("migrateDataDirToSqlite remaps legacy Cindy provider keys inside cindy-auth.json", async () => {
    const dir = tempDir("md-cindy-migrate-");
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        models: {
          default: { model: "legacy-cindy/claude-sonnet-4-6" },
          providers: {
            "legacy-cindy": {
              type: "cindy",
              models: [{ id: "claude-sonnet-4-6", input: ["text", "image"] }]
            }
          }
        }
      })
    );
    saveCindyAuthProfile("legacy-cindy", makePersonalProfile(), dir);

    const report = await migrateDataDirToSqlite({ dataDir: dir, backup: false });
    const mapped = report.providers.find((p) => p.oldId === "legacy-cindy")?.newId;
    expect(mapped).toBeTruthy();
    expect(mapped).not.toBe("legacy-cindy");
    expect(getCindyAuthStatus("legacy-cindy", dir).configured).toBe(false);
    expect(getCindyAuthStatus(mapped!, dir).configured).toBe(true);
  });

  test("creating, checking, listing models, fetching balance, and deleting a Cindy provider cleans up auth artifacts", async () => {
    const dir = tempDir("md-cindy-settings-");
    const prevDataDir = process.env.MANDATE_DATA_DIR;
    process.env.MANDATE_DATA_DIR = dir;
    const mandateStore = new MandateStore(dir);
    try {
      const providerStore = new ProviderStore(mandateStore.db);
      const appSettingsStore = new AppSettingsStore(mandateStore.db);
      const cindyStore = new MemoryJsonStore<CindyAuthStoreFile>({});
      const httpClient: HttpClient = {
        async fetch(input) {
          const url = String(input);
          if (url.endsWith("/api/auth/phone/verify-code")) {
            return Response.json({
              status: "ok",
              accessToken: makeJwt(3600),
              refreshToken: "rt_settings_phone",
              membership: { id: "m_settings", kind: "personal", displayName: "Alex", email: "alex@example.test" }
            });
          }
          if (url.endsWith("/api/model-access/credentials")) {
            return Response.json({ endpoint: "https://gw.cindy.com.cn", apiKey: "ck_settings" });
          }
          if (url.includes("/api/model-access/models")) {
            return Response.json({
              accountTier: "pro",
              models: [
                {
                  id: "deepseek-chat",
                  mode: "chat",
                  nativeApi: "openai-chat",
                  modalities: { input: ["text"] },
                  availability: "available"
                },
                {
                  id: "claude-sonnet-4-6",
                  mode: "chat",
                  nativeApi: "anthropic-messages",
                  modalities: { input: ["text", "image"] },
                  efforts: ["low", "high"],
                  availability: "available"
                },
                { id: "custom-anthropic-alias", mode: "chat", nativeApi: "anthropic-messages", availability: "available" }
              ]
            });
          }
          if (url.includes("/api/model-access/balance")) {
            return Response.json({
              available: "50",
              planCredits: "50",
              purchasedCredits: "0",
              promotionalCredits: "0",
              observedAt: "2026-12-10T00:00:00.000Z"
            });
          }
          return new Response("not found", { status: 404 });
        }
      };

      const app = new Hono();
      let reloadCalls = 0;
      const settingsEvents: Array<{ reason: string; providerId?: string }> = [];
      const loadLive = (): Config => {
        const dbProvidersAuthoritative = appSettingsStore.isProvidersManaged() || providerStore.count() > 0;
        return loadConfig(dir, undefined, {
          dbOverlay: appSettingsStore.toFlatOverlay(
            dbProvidersAuthoritative ? providerStore.toConfigRecord() : undefined
          ),
          dbProvidersAuthoritative
        });
      };
      mountSettingsRoutes(app, {
        store: mandateStore,
        providerStore,
        appSettingsStore,
        cindyAuthStore: cindyStore,
        httpClient,
        onSettingsChanged: (event) => {
          settingsEvents.push(event);
        },
        reloadConfig: () => {
          reloadCalls += 1;
          return loadLive();
        }
      });

      const createRes = await app.request("/api/settings/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Cindy", type: "cindy", models: [] })
      });
      expect(createRes.status).toBe(201);
      const created = await createRes.json() as { ok: true; id: string; provider: { type: string; billing: string; cindyAuth: unknown } };
      expect(created.provider.type).toBe("cindy");
      expect(created.provider.billing).toBe("plan");
      expect(created.provider.cindyAuth).toEqual({ status: "missing", configured: false });

      const checkRes = await app.request(`/api/settings/providers/${encodeURIComponent(created.id)}/check`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({})
      });
      expect(await checkRes.json()).toEqual({
        ok: true,
        providerName: created.id,
        result: "unchecked",
        reason: "signed-in-only"
      });

      // Phone sign-in keeps models empty so the user picks models from the catalog
      // instead of auto-importing the entire Cindy catalog, while still broadcasting
      // a settings change so other open views refresh auth status.
      const eventsBeforeVerify = settingsEvents.length;
      const verifyRes = await app.request(API_ROUTES.cindyAuthPhoneVerify, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerName: created.id, realm: "cn", phone: "13800138000", code: "123456" })
      });
      expect(verifyRes.status).toBe(200);
      expect(settingsEvents.slice(eventsBeforeVerify)).toContainEqual({
        reason: "provider-updated",
        providerId: created.id
      });
      const afterSignInConfig = await (await app.request("/api/settings/config")).json() as {
        models: { default: { model: string }; providers: Record<string, { models: Array<{ id: string; input: string[]; supportsReasoning?: boolean }> }> };
      };
      expect(afterSignInConfig.models.providers[created.id]?.models).toEqual([]);
      expect(afterSignInConfig.models.default.model).toBe("");

      const reloadsBeforeList = reloadCalls;
      const modelsRes = await app.request(`/api/settings/providers/${encodeURIComponent(created.id)}/models?refresh=1`);
      const listed = await modelsRes.json() as { ok: true; source: string; models: Array<{ id: string; input: string[]; supportsReasoning?: boolean }> };
      expect(listed.source).toBe("plan");
      expect(listed.models.map((m) => ({ id: m.id, input: m.input, supportsReasoning: m.supportsReasoning }))).toEqual([
        { id: "deepseek-chat", input: ["text"], supportsReasoning: false },
        { id: "claude-sonnet-4-6", input: ["text", "image"], supportsReasoning: true },
        { id: "custom-anthropic-alias", input: ["text", "image"], supportsReasoning: false }
      ]);
      expect(reloadCalls).toBeGreaterThanOrEqual(reloadsBeforeList);

      // Persisting a Cindy decision model through PATCH /api/settings/providers/:id preserves kind="decision".
      const patchRes = await app.request(`/api/settings/providers/${encodeURIComponent(created.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          models: [
            { id: "typesafe/jev-1.14", input: ["text"], supportsReasoning: false, kind: "decision" }
          ]
        })
      });
      expect(patchRes.status).toBe(200);
      const afterPatchConfig = await (await app.request("/api/settings/config")).json() as {
        models: { providers: Record<string, { models: Array<{ id: string; kind?: string }> }> };
      };
      expect(afterPatchConfig.models.providers[created.id]?.models).toEqual([
        expect.objectContaining({ id: "typesafe/jev-1.14", kind: "decision" })
      ]);

      const balRes = await app.request(`/api/settings/cindy/balance?providerName=${encodeURIComponent(created.id)}`);
      const bal = await balRes.json() as { ok: true; balance: { kind: string } };
      expect(bal.balance.kind).toBe("personal");

      // Logout clears the Cindy quota entry and broadcasts settingsChanged so open views drop stale balances.
      const eventsBeforeLogout = settingsEvents.length;
      const logoutRes = await app.request(API_ROUTES.cindyAuthLogout, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerName: created.id })
      });
      expect(logoutRes.status).toBe(200);
      expect(settingsEvents.slice(eventsBeforeLogout)).toContainEqual({
        reason: "provider-updated",
        providerId: created.id
      });
      const quotasAfterLogout = await (await app.request(API_ROUTES.settingsAcpQuotas)).json() as {
        ok: true;
        providers: Array<{ providerId?: string }>;
      };
      expect(quotasAfterLogout.providers).toEqual([]);

      const delRes = await app.request(`/api/settings/providers/${encodeURIComponent(created.id)}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      expect(getCindyAuthProfile(created.id, cindyStore)).toBeNull();
    } finally {
      mandateStore.db.close();
      if (prevDataDir === undefined) delete process.env.MANDATE_DATA_DIR;
      else process.env.MANDATE_DATA_DIR = prevDataDir;
    }
  });
});

describe("Cindy BYOK providers and credentials", () => {
  test("ensureCindyByokCredentials single-flights, normalizes endpoints, handles pending/revoked/error, and refreshes on rejectedApiKey", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-byok-cred", makeOrgProfile(), store);

    let credCalls = 0;
    let phase: "initial" | "rotated" = "initial";
    const httpClient: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url === "https://model-access.cindy.app/api/model-access/byok/credentials?schemaVersion=1") {
          credCalls += 1;
          await new Promise((r) => setTimeout(r, 10));
          return Response.json({
            schemaVersion: 1,
            organizationId: "org_1",
            credentials: phase === "initial"
              ? [
                  {
                    providerId: "byok-uuid-1",
                    connectionRevision: 2,
                    status: "ready",
                    endpoint: "https://byok-gw.cindy.app/v1/",
                    apiKey: "sk-byok-1"
                  },
                  {
                    providerId: "byok-uuid-pending",
                    connectionRevision: 1,
                    status: "pending"
                  },
                  {
                    providerId: "byok-uuid-revoked",
                    connectionRevision: 1,
                    status: "error",
                    code: "REVOKED"
                  },
                  {
                    providerId: "byok-uuid-bad-url",
                    connectionRevision: 1,
                    status: "ready",
                    endpoint: "ftp://invalid.example",
                    apiKey: "sk-bad"
                  }
                ]
              : [
                  {
                    providerId: "byok-uuid-1",
                    connectionRevision: 3,
                    status: "ready",
                    endpoint: "https://byok-gw2.cindy.app/v1",
                    apiKey: "sk-byok-2"
                  }
                ]
          });
        }
        return new Response("not found", { status: 404 });
      }
    };

    const [a, b] = await Promise.all([
      ensureCindyByokCredentials("cindy-byok-cred", "byok-uuid-1", store, { httpClient }),
      ensureCindyByokCredentials("cindy-byok-cred", "byok-uuid-1", store, { httpClient })
    ]);
    expect(credCalls).toBe(1);
    expect(a.endpoint).toBe("https://byok-gw.cindy.app");
    expect(a.apiKey).toBe("sk-byok-1");
    expect(b.apiKey).toBe("sk-byok-1");

    // Subsequent call hits cache without hitting network.
    const cached = await ensureCindyByokCredentials("cindy-byok-cred", "byok-uuid-1", store, { httpClient });
    expect(credCalls).toBe(1);
    expect(cached.apiKey).toBe("sk-byok-1");

    // Pending, revoked, invalid URL, and missing providers return clear errors.
    await expect(
      ensureCindyByokCredentials("cindy-byok-cred", "byok-uuid-pending", store, { httpClient })
    ).rejects.toThrow(/still provisioning/i);
    await expect(
      ensureCindyByokCredentials("cindy-byok-cred", "byok-uuid-revoked", store, { httpClient })
    ).rejects.toThrow(/revoked/i);
    await expect(
      ensureCindyByokCredentials("cindy-byok-cred", "byok-uuid-bad-url", store, { httpClient })
    ).rejects.toThrow(/unavailable/i);

    // Rejected API key forces re-sync and caches rotated key.
    phase = "rotated";
    const rotated = await ensureCindyByokCredentials("cindy-byok-cred", "byok-uuid-1", store, {
      httpClient,
      rejectedApiKey: "sk-byok-1"
    });
    expect(rotated.endpoint).toBe("https://byok-gw2.cindy.app");
    expect(rotated.apiKey).toBe("sk-byok-2");

    // Personal account is rejected immediately without network calls.
    const personalStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile("cindy-personal", makePersonalProfile(), personalStore);
    await expect(
      ensureCindyByokCredentials("cindy-personal", "byok-uuid-1", personalStore, { httpClient })
    ).rejects.toThrow(/enterprise organization account/i);
  });

  test("fetchCindyModels fetches BYOK providers (with v3->v1 fallback), enforces upstreamAccess/mode filtering, and updates modelApis + byokModelProviders", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-models",
      makeOrgProfile({
        gatewayEndpoint: "https://platform-gw.cindy.app",
        gatewayApiKey: "sk-platform-1",
        modelApis: {
          "byok-factory/claude-sonnet-5-5": "responses"
        },
        byokCredentials: {
          "byok-uuid-factory": {
            endpoint: "https://byok-gw.cindy.app",
            apiKey: "sk-byok-keep",
            connectionRevision: 3
          },
          "byok-uuid-stale": {
            endpoint: "https://byok-gw.cindy.app",
            apiKey: "sk-byok-drop",
            connectionRevision: 1
          }
        }
      }),
      store
    );

    let factoryConnectionRevision = 3;
    const seenUrls: string[] = [];
    const byokCapHeaders: Record<string, string | null> = {};
    const httpClient: HttpClient = {
      async fetch(input, init) {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes("/api/model-access/byok/providers")) {
          byokCapHeaders[url] = new Headers(init?.headers).get("x-cindy-model-capabilities");
        }
        if (url === "https://model-access.cindy.app/api/model-access/models?schemaVersion=5") {
          return Response.json({
            schemaVersion: 5,
            models: [
              {
                id: "anthropic/claude-sonnet-5-5",
                mode: "chat",
                modalities: { input: ["text", "image"], output: ["text"] },
                perAgent: { pi: { wireProtocol: "openai-responses", efforts: ["high"] } },
                availability: "available"
              },
              {
                id: "auto/grp_platform",
                mode: "chat",
                modalities: { input: ["text"], output: ["text"] },
                perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["high"] } },
                availability: "available"
              }
            ]
          });
        }
        if (url === "https://model-access.cindy.app/api/model-access/byok/providers?schemaVersion=3") {
          return new Response("unsupported schemaVersion", { status: 400 });
        }
        if (url === "https://model-access.cindy.app/api/model-access/byok/providers?schemaVersion=2") {
          return Response.json({
            schemaVersion: 2,
            organizationId: "org_1",
            revision: `rev-${factoryConnectionRevision}`,
            providers: [
              {
                id: "byok-uuid-factory",
                name: "Factory",
                connectionRevision: factoryConnectionRevision,
                models: [
                  {
                    id: "byok-factory/claude-sonnet-5-5",
                    mode: "chat",
                    modalities: { input: ["text", "image"], output: ["text"] },
                    perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["low", "high"] } }
                  },
                  {
                    id: "auto/grp_byok_1",
                    mode: "chat",
                    modalities: { input: ["text"], output: ["text"] },
                    perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["medium"] } }
                  },
                  {
                    id: "byok-factory/gpt-image-1",
                    mode: "image_generation",
                    agents: [],
                    perAgent: {},
                    modalities: { input: ["text"], output: ["image"] }
                  }
                ]
              },
              {
                id: "byok-uuid-locked",
                name: "Locked Upstream",
                connectionRevision: 1,
                upstreamAccess: { state: "requires_application", reason: "not_listed" },
                models: [
                  {
                    id: "byok-locked/claude-opus-5-5",
                    mode: "chat",
                    modalities: { input: ["text"], output: ["text"] },
                    perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["high"] } }
                  }
                ]
              }
            ]
          });
        }
        if (url === "https://platform-gw.cindy.app/v1/models") {
          return Response.json({
            data: [
              { id: "anthropic/claude-sonnet-5-5", mode: "chat" },
              { id: "auto/grp_gateway" },
              { id: "byok-factory/claude-sonnet-5-5" },
              { id: "byok-locked/claude-opus-5-5" },
              { id: "byok-unauthorized/secret-model" },
              { id: "openai/text-embedding-3-small", mode: "embedding" }
            ]
          });
        }
        if (url === "https://model-access.cindy.app/api/model-access/byok/credentials?schemaVersion=1") {
          return Response.json({
            schemaVersion: 1,
            organizationId: "org_1",
            credentials: [
              {
                providerId: "byok-uuid-factory",
                connectionRevision: factoryConnectionRevision,
                status: "ready",
                endpoint: "https://byok-gw-v4.cindy.app",
                apiKey: "sk-byok-v4"
              }
            ]
          });
        }
        if (url === "https://byok-gw-v4.cindy.app/v1/messages") {
          return Response.json({ ok: true, endpoint: "v4" });
        }
        return new Response("not found", { status: 404 });
      }
    };

    const result = await fetchCindyModels("cindy-byok-models", { httpClient, authStore: store });
    expect(seenUrls).toEqual([
      "https://model-access.cindy.app/api/model-access/models?schemaVersion=5",
      "https://model-access.cindy.app/api/model-access/byok/providers?schemaVersion=3",
      "https://model-access.cindy.app/api/model-access/byok/providers?schemaVersion=2",
      "https://platform-gw.cindy.app/v1/models"
    ]);
    expect(byokCapHeaders).toEqual({
      "https://model-access.cindy.app/api/model-access/byok/providers?schemaVersion=3": "byok_plugin_engines",
      "https://model-access.cindy.app/api/model-access/byok/providers?schemaVersion=2": null
    });
    // Wire API changed from stale "responses" to authoritative "messages" -> triggers runtime rebuild.
    expect(result.modelApisChanged).toBe(true);
    expect(result.models).toEqual([
      {
        id: "anthropic/claude-sonnet-5-5",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "responses",
        declared: { image: true, reasoning: true }
      },
      {
        id: "byok-factory/claude-sonnet-5-5",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "messages",
        declared: { image: true, reasoning: true }
      },
      {
        id: "openai/text-embedding-3-small",
        input: ["text"],
        supportsReasoning: false,
        kind: "embedding",
        declared: { image: false, reasoning: false }
      }
    ]);

    const saved = getCindyAuthProfile("cindy-byok-models", store);
    expect(saved?.modelApis).toEqual({
      "anthropic/claude-sonnet-5-5": "responses",
      "byok-factory/claude-sonnet-5-5": "messages"
    });
    expect(saved?.byokModelProviders).toEqual({
      "byok-factory/claude-sonnet-5-5": "byok-uuid-factory"
    });
    // Stale BYOK credential pruned; active provider credential at matching revision kept.
    expect(saved?.byokCredentials).toEqual({
      "byok-uuid-factory": {
        endpoint: "https://byok-gw.cindy.app",
        apiKey: "sk-byok-keep",
        connectionRevision: 3
      }
    });
    expect(cindyModelApi("cindy-byok-models", "byok-factory/claude-sonnet-5-5")).toBe("messages");
    expect(saved?.modelApis?.["auto/grp_byok_1"]).toBeUndefined();
    expect(saved?.modelApis?.["auto/grp_platform"]).toBeUndefined();

    // When connectionRevision advances (e.g. BYOK endpoint moved), refresh invalidates
    // the older credential so the next inference request resyncs the new endpoint.
    factoryConnectionRevision = 4;
    await fetchCindyModels("cindy-byok-models", { httpClient, authStore: store });
    expect(getCindyAuthProfile("cindy-byok-models", store)?.byokCredentials).toBeUndefined();
    const byokFetch = createCindyGatewayFetch({
      providerName: "cindy-byok-models",
      modelId: "byok-factory/claude-sonnet-5-5",
      baseFetch: httpClient.fetch,
      authStore: store
    });
    const res = await byokFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, endpoint: "v4" });
    expect(getCindyAuthProfile("cindy-byok-models", store)?.byokCredentials?.["byok-uuid-factory"]).toEqual({
      endpoint: "https://byok-gw-v4.cindy.app",
      apiKey: "sk-byok-v4",
      connectionRevision: 4
    });

    // Plugin-engine BYOK providers (returned on schemaVersion=3 only when
    // x-cindy-model-capabilities: byok_plugin_engines is sent) with empty perAgent
    // still resolve wireProtocol, image input, reasoning efforts, and provider mapping.
    const pluginStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-plugin",
      makeOrgProfile({
        gatewayEndpoint: "https://platform-gw.cindy.app",
        gatewayApiKey: "sk-platform-1"
      }),
      pluginStore
    );
    const pluginHttp: HttpClient = {
      async fetch(input, init) {
        const url = String(input);
        if (url === "https://model-access.cindy.app/api/model-access/models?schemaVersion=5") {
          return Response.json({ schemaVersion: 5, models: [] });
        }
        if (url === "https://model-access.cindy.app/api/model-access/byok/providers?schemaVersion=3") {
          const cap = new Headers(init?.headers).get("x-cindy-model-capabilities");
          if (cap !== "byok_plugin_engines") {
            return Response.json({ schemaVersion: 3, organizationId: "org_1", revision: "rev-no-cap", providers: [] });
          }
          return Response.json({
            schemaVersion: 3,
            capabilities: ["byok_plugin_engines"],
            organizationId: "org_1",
            revision: "rev-plugin",
            providers: [
              {
                id: "byok-uuid-plugin",
                name: "Factory",
                connectionRevision: 1,
                pluginEngine: { market: "organization", pluginId: "p1", ghostId: "g1", name: "Factory Droid" },
                models: [
                  {
                    id: "byok-factory/claude-opus-5-5",
                    mode: "chat",
                    agents: [],
                    perAgent: {},
                    efforts: ["low", "high"],
                    modalities: { input: ["text", "image"], output: ["text"] },
                    pluginEngine: { wireProtocol: "anthropic-messages" }
                  }
                ]
              }
            ]
          });
        }
        if (url === "https://platform-gw.cindy.app/v1/models") {
          return Response.json({ data: [] });
        }
        return new Response("not found", { status: 404 });
      }
    };
    const pluginRes = await fetchCindyModels("cindy-byok-plugin", { httpClient: pluginHttp, authStore: pluginStore });
    expect(pluginRes.models).toEqual([
      {
        id: "byok-factory/claude-opus-5-5",
        input: ["text", "image"],
        supportsReasoning: true,
        protocol: "messages",
        declared: { image: true, reasoning: true }
      }
    ]);
    const savedPlugin = getCindyAuthProfile("cindy-byok-plugin", pluginStore);
    expect(savedPlugin?.byokModelProviders).toEqual({ "byok-factory/claude-opus-5-5": "byok-uuid-plugin" });
    expect(savedPlugin?.modelApis).toEqual({ "byok-factory/claude-opus-5-5": "messages" });
  });

  test("createCindyGatewayFetch routes synced BYOK models via BYOK key, retries on 401/403 rotation, guards cross-account switch, and rejects unsynced/personal BYOK", async () => {
    const store = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-fetch",
      makeOrgProfile({
        gatewayEndpoint: "https://platform-gw.cindy.app",
        gatewayApiKey: "sk-platform-1",
        modelApis: {
          "anthropic/claude-sonnet-5-5": "messages",
          "byok-factory/claude-sonnet-5-5": "messages"
        },
        byokModelProviders: {
          "byok-factory/claude-sonnet-5-5": "byok-uuid-1"
        }
      }),
      store
    );

    let currentByokKey = "sk-byok-v1";
    const calls: Array<{ url: string; auth: string | null }> = [];
    const httpClient: HttpClient = {
      async fetch(input, init) {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization");
        calls.push({ url, auth });
        if (url === "https://model-access.cindy.app/api/model-access/byok/credentials?schemaVersion=1") {
          return Response.json({
            schemaVersion: 1,
            organizationId: "org_1",
            credentials: [
              {
                providerId: "byok-uuid-1",
                connectionRevision: 1,
                status: "ready",
                endpoint: "https://byok-gw.cindy.app",
                apiKey: currentByokKey
              }
            ]
          });
        }
        if (url === "https://byok-gw.cindy.app/v1/messages") {
          if (auth !== `Bearer ${currentByokKey}`) {
            return new Response("invalid byok key", { status: 403 });
          }
          return Response.json({ ok: true, usedKey: auth });
        }
        if (url === "https://platform-gw.cindy.app/v1/messages") {
          return Response.json({ ok: true, usedKey: auth });
        }
        return new Response("not found", { status: 404 });
      }
    };

    // 1. Synced BYOK model fetches BYOK credentials on demand and never sends platform key.
    const byokFetch = createCindyGatewayFetch({
      providerName: "cindy-byok-fetch",
      modelId: "byok-factory/claude-sonnet-5-5",
      baseFetch: httpClient.fetch,
      authStore: store
    });
    const r1 = await byokFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: true, usedKey: "Bearer sk-byok-v1" });

    // 2. Platform model still routes through platform endpoint + platform key.
    const platformFetch = createCindyGatewayFetch({
      providerName: "cindy-byok-fetch",
      modelId: "anthropic/claude-sonnet-5-5",
      baseFetch: httpClient.fetch,
      authStore: store
    });
    const rPlatform = await platformFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" });
    expect(rPlatform.status).toBe(200);
    expect(await rPlatform.json()).toEqual({ ok: true, usedKey: "Bearer sk-platform-1" });

    // 3. Key rotation on server triggers 403 -> BYOK credentials resync -> replay succeeds.
    currentByokKey = "sk-byok-v2";
    const r2 = await byokFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, usedKey: "Bearer sk-byok-v2" });

    // 4. Unsynced BYOK models and ignored `auto/*` models fail clearly without hitting any gateway.
    const callsBeforeReject = calls.length;
    const unsyncedFetch = createCindyGatewayFetch({
      providerName: "cindy-byok-fetch",
      modelId: "byok-other/not-synced",
      baseFetch: httpClient.fetch,
      authStore: store
    });
    await expect(
      unsyncedFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" })
    ).rejects.toThrow(/Refresh Cindy models in Settings/i);

    const autoFetch = createCindyGatewayFetch({
      providerName: "cindy-byok-fetch",
      modelId: "auto/grp_any",
      baseFetch: httpClient.fetch,
      authStore: store
    });
    await expect(
      autoFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" })
    ).rejects.toThrow(/not supported/i);
    expect(calls.length).toBe(callsBeforeReject);

    // 6. Personal account rejects BYOK models clearly without hitting gateway.
    const personalStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-personal",
      makePersonalProfile({
        gatewayEndpoint: "https://platform-gw.cindy.app",
        gatewayApiKey: "sk-personal-1"
      }),
      personalStore
    );
    const personalByokFetch = createCindyGatewayFetch({
      providerName: "cindy-byok-personal",
      modelId: "byok-factory/claude-sonnet-5-5",
      baseFetch: httpClient.fetch,
      authStore: personalStore
    });
    await expect(
      personalByokFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" })
    ).rejects.toThrow(/enterprise organization account/i);

    // 7. Account switch while a BYOK 403 triggers retry returns the original 403
    //    and never replays Account A's request under Account B's credentials.
    const switchStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-switch",
      makeOrgProfile({
        deviceId: "dev-A",
        byokModelProviders: { "byok-factory/claude-sonnet-5-5": "byok-uuid-1" },
        byokCredentials: {
          "byok-uuid-1": { endpoint: "https://byok-gw-a.cindy.app", apiKey: "sk-byok-a" }
        }
      }),
      switchStore
    );
    const seenSwitchUrls: string[] = [];
    const switchHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        seenSwitchUrls.push(url);
        if (url === "https://byok-gw-a.cindy.app/v1/messages") {
          saveCindyAuthProfile(
            "cindy-byok-switch",
            makeOrgProfile({
              deviceId: "dev-B",
              byokModelProviders: { "byok-factory/claude-sonnet-5-5": "byok-uuid-1" },
              byokCredentials: {
                "byok-uuid-1": { endpoint: "https://byok-gw-b.cindy.app", apiKey: "sk-byok-b" }
              }
            }),
            switchStore
          );
          return new Response("unauthorized", { status: 403 });
        }
        return Response.json({ ok: true });
      }
    };
    const switchFetch = createCindyGatewayFetch({
      providerName: "cindy-byok-switch",
      modelId: "byok-factory/claude-sonnet-5-5",
      baseFetch: switchHttp.fetch,
      authStore: switchStore
    });
    const switchRes = await switchFetch(`${CINDY_PLACEHOLDER_ORIGIN}/v1/messages`, { method: "POST" });
    expect(switchRes.status).toBe(403);
    expect(seenSwitchUrls).toEqual(["https://byok-gw-a.cindy.app/v1/messages"]);

    // 8. Overlapping late `/byok/credentials` response carrying an older connectionRevision
    //    cannot overwrite or return after a model refresh advances connectionRevision.
    const raceStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-rev-race",
      makeOrgProfile({
        gatewayEndpoint: "https://platform-gw.cindy.app",
        gatewayApiKey: "sk-platform-1",
        byokModelProviders: { "byok-factory/claude-sonnet-5-5": "byok-uuid-1" },
        byokProviderRevisions: { "byok-uuid-1": 3 }
      }),
      raceStore
    );
    let releaseSlowCreds: () => void = () => {};
    const slowCredsGate = new Promise<void>((resolve) => {
      releaseSlowCreds = resolve;
    });
    let credAttempt = 0;
    const raceHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url === "https://model-access.cindy.app/api/model-access/models?schemaVersion=5") {
          return Response.json({ schemaVersion: 5, models: [] });
        }
        if (url === "https://model-access.cindy.app/api/model-access/byok/providers?schemaVersion=3") {
          return Response.json({
            schemaVersion: 3,
            organizationId: "org_1",
            revision: "rev-4",
            providers: [
              {
                id: "byok-uuid-1",
                name: "Factory",
                connectionRevision: 4,
                models: [
                  {
                    id: "byok-factory/claude-sonnet-5-5",
                    mode: "chat",
                    perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["high"] } }
                  }
                ]
              }
            ]
          });
        }
        if (url === "https://platform-gw.cindy.app/v1/models") {
          return Response.json({ data: [] });
        }
        if (url === "https://model-access.cindy.app/api/model-access/byok/credentials?schemaVersion=1") {
          credAttempt += 1;
          if (credAttempt === 1) {
            await slowCredsGate;
            return Response.json({
              schemaVersion: 1,
              organizationId: "org_1",
              credentials: [
                {
                  providerId: "byok-uuid-1",
                  connectionRevision: 3,
                  status: "ready",
                  endpoint: "https://old-dead-gw.cindy.app",
                  apiKey: "sk-byok-v3"
                }
              ]
            });
          }
          return Response.json({
            schemaVersion: 1,
            organizationId: "org_1",
            credentials: [
              {
                providerId: "byok-uuid-1",
                connectionRevision: 4,
                status: "ready",
                endpoint: "https://new-live-gw.cindy.app",
                apiKey: "sk-byok-v4"
              }
            ]
          });
        }
        return new Response("not found", { status: 404 });
      }
    };
    const inFlightOldCreds = ensureCindyByokCredentials("cindy-byok-rev-race", "byok-uuid-1", raceStore, {
      httpClient: raceHttp
    });
    await fetchCindyModels("cindy-byok-rev-race", { httpClient: raceHttp, authStore: raceStore });
    expect(getCindyAuthProfile("cindy-byok-rev-race", raceStore)?.byokProviderRevisions).toEqual({
      "byok-uuid-1": 4
    });
    releaseSlowCreds();
    await expect(inFlightOldCreds).rejects.toThrow(/out of date/i);
    // Stale rev-3 credential must NOT have been cached.
    expect(getCindyAuthProfile("cindy-byok-rev-race", raceStore)?.byokCredentials).toBeUndefined();
    // Next call fetches rev-4 and returns the new endpoint.
    const freshCreds = await ensureCindyByokCredentials("cindy-byok-rev-race", "byok-uuid-1", raceStore, {
      httpClient: raceHttp
    });
    expect(freshCreds.endpoint).toBe("https://new-live-gw.cindy.app");
    expect(freshCreds.apiKey).toBe("sk-byok-v4");

    // 9. Syncing provider B with stale ready/pending/error rows for provider A preserves A's valid newer cached credential,
    //    while a same-or-newer revocation row still removes A's cached credential.
    const preserveStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-preserve-a",
      makeOrgProfile({
        byokModelProviders: { "byok-a/m": "byok-a", "byok-b/m": "byok-b" },
        byokProviderRevisions: { "byok-a": 5, "byok-b": 1 },
        byokCredentials: {
          "byok-a": { endpoint: "https://a-v5.cindy.app", apiKey: "sk-a-v5", connectionRevision: 5 }
        }
      }),
      preserveStore
    );
    let aRow: Record<string, unknown> = {
      providerId: "byok-a",
      connectionRevision: 4,
      status: "pending"
    };
    const preserveHttp: HttpClient = {
      async fetch() {
        return Response.json({
          schemaVersion: 1,
          organizationId: "org_1",
          credentials: [
            aRow,
            { providerId: "byok-b", connectionRevision: 1, status: "ready", endpoint: "https://b-v1.cindy.app", apiKey: "sk-b-v1" }
          ]
        });
      }
    };
    const bCred = await ensureCindyByokCredentials("cindy-byok-preserve-a", "byok-b", preserveStore, { httpClient: preserveHttp });
    expect(bCred.apiKey).toBe("sk-b-v1");
    const aCredAfterPending = await ensureCindyByokCredentials("cindy-byok-preserve-a", "byok-a", preserveStore, { httpClient: preserveHttp });
    expect(aCredAfterPending.endpoint).toBe("https://a-v5.cindy.app");
    expect(aCredAfterPending.apiKey).toBe("sk-a-v5");

    // Stale ready row (rev 4) also keeps rev 5.
    aRow = { providerId: "byok-a", connectionRevision: 4, status: "ready", endpoint: "https://a-v4.cindy.app", apiKey: "sk-a-v4" };
    await ensureCindyByokCredentials("cindy-byok-preserve-a", "byok-b", preserveStore, { httpClient: preserveHttp, rejectedApiKey: "sk-b-v1" });
    expect(getCindyAuthProfile("cindy-byok-preserve-a", preserveStore)?.byokCredentials?.["byok-a"]?.apiKey).toBe("sk-a-v5");

    // Same-revision revocation (rev 5) DOES drop rev 5.
    aRow = { providerId: "byok-a", connectionRevision: 5, status: "error", code: "REVOKED" };
    await ensureCindyByokCredentials("cindy-byok-preserve-a", "byok-b", preserveStore, { httpClient: preserveHttp, rejectedApiKey: "sk-b-v1" });
    expect(getCindyAuthProfile("cindy-byok-preserve-a", preserveStore)?.byokCredentials?.["byok-a"]).toBeUndefined();
  });

  test("fetchCindyModels persists platform modelApis + accountTier before BYOK stalls, ignores auto/* models, and clears stale BYOK for personal accounts", async () => {
    // 1. Stalled /byok/providers aborted by caller signal still leaves platform modelApis + accountTier persisted.
    const stallStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-stall",
      makeOrgProfile({
        gatewayEndpoint: "https://platform-gw.cindy.app",
        gatewayApiKey: "sk-platform-1"
      }),
      stallStore
    );
    const ac = new AbortController();
    const stallHttp: HttpClient = {
      async fetch(input, init) {
        const url = String(input);
        if (url === "https://model-access.cindy.app/api/model-access/models?schemaVersion=5") {
          return Response.json({
            schemaVersion: 5,
            accountTier: "enterprise",
            models: [
              {
                id: "custom/platform-alias",
                mode: "chat",
                perAgent: { pi: { wireProtocol: "openai-responses", efforts: ["high"] } },
                availability: "available"
              }
            ]
          });
        }
        if (url.includes("/api/model-access/byok/providers")) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
          });
        }
        return new Response("not found", { status: 404 });
      }
    };
    const pending = fetchCindyModels("cindy-byok-stall", {
      httpClient: stallHttp,
      authStore: stallStore,
      signal: ac.signal
    });
    setTimeout(() => ac.abort(new Error("post-login-timeout")), 15);
    await expect(pending).rejects.toThrow("post-login-timeout");
    const afterAbort = getCindyAuthProfile("cindy-byok-stall", stallStore);
    expect(afterAbort?.accountTier).toBe("enterprise");
    expect(afterAbort?.modelApis?.["custom/platform-alias"]).toBe("responses");
    expect(cindyModelApi("cindy-byok-stall", "custom/platform-alias")).toBe("responses");

    // 2. Refresh strips any legacy `auto/*` entries and excludes `auto/*` from gateway `/v1/models`.
    const autoStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-auto-ignore",
      makeOrgProfile({
        gatewayEndpoint: "https://platform-gw.cindy.app",
        gatewayApiKey: "sk-platform-1",
        modelApis: {
          "anthropic/claude-sonnet-5-5": "messages",
          "auto/grp_legacy": "messages"
        }
      }),
      autoStore
    );
    const autoHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        if (url === "https://model-access.cindy.app/api/model-access/models?schemaVersion=5") {
          return Response.json({
            schemaVersion: 5,
            models: [
              {
                id: "anthropic/claude-sonnet-5-5",
                mode: "chat",
                perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["high"] } },
                availability: "available"
              },
              {
                id: "auto/grp_platform",
                mode: "chat",
                perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["high"] } },
                availability: "available"
              }
            ]
          });
        }
        if (url.includes("/api/model-access/byok/providers")) {
          return new Response("byok down", { status: 503 });
        }
        if (url === "https://platform-gw.cindy.app/v1/models") {
          return Response.json({
            data: [
              { id: "auto/grp_legacy" },
              { id: "auto/grp_unauthorized" },
              { id: "openai/text-embedding-3-small", mode: "embedding" }
            ]
          });
        }
        return new Response("not found", { status: 404 });
      }
    };
    const autoRes = await fetchCindyModels("cindy-byok-auto-ignore", { httpClient: autoHttp, authStore: autoStore });
    expect(autoRes.models.map((m) => m.id)).toEqual([
      "anthropic/claude-sonnet-5-5",
      "openai/text-embedding-3-small"
    ]);
    expect(getCindyAuthProfile("cindy-byok-auto-ignore", autoStore)?.modelApis).toEqual({
      "anthropic/claude-sonnet-5-5": "messages"
    });

    // 3. Personal account skips `/byok/providers` and clears any stale BYOK state.
    const personalStore = new MemoryJsonStore<CindyAuthStoreFile>({});
    saveCindyAuthProfile(
      "cindy-byok-personal-clean",
      makePersonalProfile({
        gatewayEndpoint: "https://platform-gw.cindy.app",
        gatewayApiKey: "sk-personal-1",
        byokModelProviders: { "byok-factory/stale": "byok-uuid-1" },
        byokCredentials: { "byok-uuid-1": { endpoint: "https://byok-gw.cindy.app", apiKey: "sk-byok-stale" } }
      }),
      personalStore
    );
    const personalUrls: string[] = [];
    const personalHttp: HttpClient = {
      async fetch(input) {
        const url = String(input);
        personalUrls.push(url);
        if (url.includes("/api/model-access/models")) {
          return Response.json({
            schemaVersion: 5,
            models: [
              {
                id: "anthropic/claude-sonnet-5-5",
                mode: "chat",
                perAgent: { pi: { wireProtocol: "anthropic-messages", efforts: ["high"] } },
                availability: "available"
              }
            ]
          });
        }
        if (url === "https://platform-gw.cindy.app/v1/models") {
          return Response.json({ data: [] });
        }
        return new Response("not found", { status: 404 });
      }
    };
    await fetchCindyModels("cindy-byok-personal-clean", { httpClient: personalHttp, authStore: personalStore });
    expect(personalUrls.some((u) => u.includes("/byok/providers"))).toBe(false);
    const afterPersonal = getCindyAuthProfile("cindy-byok-personal-clean", personalStore);
    expect(afterPersonal?.byokModelProviders).toBeUndefined();
    expect(afterPersonal?.byokCredentials).toBeUndefined();
  });

  test("Cindy models auto-detect protocol by default and honor manual responses/chat/messages overrides", () => {
    replaceCindyModelApis("cindy-proto", {
      "claude-sonnet-4-6": "messages",
      "deepseek-chat": "chat"
    });
    try {
      const patched = applySingleProviderPatch(
        {},
        {
          type: "cindy",
          models: [
            { id: "claude-sonnet-4-6", input: ["text", "image"], protocol: "chat" },
            { id: "deepseek-chat", input: ["text"], protocol: "responses" },
            { id: "qwen-max", input: ["text"], protocol: "messages" },
            { id: "auto-claude", input: ["text"] },
            { id: "judge-1", input: ["text"], kind: "decision", protocol: "chat" }
          ]
        },
        "models.providers.cindy-proto"
      );
      expect(patched.models).toEqual([
        { id: "claude-sonnet-4-6", input: ["text", "image"], protocol: "chat" },
        { id: "deepseek-chat", input: ["text"], protocol: "responses" },
        { id: "qwen-max", input: ["text"], protocol: "messages" },
        { id: "auto-claude", input: ["text"] },
        { id: "judge-1", input: ["text"], kind: "decision" }
      ]);

      const cfgDir = tempDir("md-cindy-proto-");
      const cfg = loadConfig(
        cfgDir,
        new MemoryJsonStore({
          models: {
            default: { model: "cindy-proto/claude-sonnet-4-6" },
            providers: {
              "cindy-proto": patched
            }
          }
        })
      );

      // Explicit "chat" overrides catalog "messages"
      const chatResolved = resolveModelSelection(cfg, {
        model: "cindy-proto/claude-sonnet-4-6",
        reasoningEffort: "provider-default"
      });
      expect(chatResolved.protocol).toBe("chat");
      expect(chatResolved.api).toBe("chat");
      expect(chatResolved.provider).toBe("openai-compatible");
      expect(agentProviderConfigFromResolved(chatResolved).openaiModelApi).toBe("chat");

      // Explicit "responses" overrides catalog "chat" and survives normalization
      const respResolved = resolveModelSelection(cfg, {
        model: "cindy-proto/deepseek-chat",
        reasoningEffort: "provider-default"
      });
      expect(respResolved.protocol).toBe("responses");
      expect(respResolved.api).toBe("responses");
      expect(respResolved.provider).toBe("openai-compatible");
      expect(agentProviderConfigFromResolved(respResolved).openaiModelApi).toBeUndefined();

      // Explicit "messages" overrides fallback "chat" and routes to Anthropic family
      const msgResolved = resolveModelSelection(cfg, {
        model: "cindy-proto/qwen-max",
        reasoningEffort: "provider-default"
      });
      expect(msgResolved.protocol).toBe("messages");
      expect(msgResolved.api).toBe("messages");
      expect(msgResolved.provider).toBe("anthropic");
      expect(agentProviderConfigFromResolved(msgResolved).openaiModelApi).toBeUndefined();

      // Omitted protocol uses automatic detection (fallback / catalog)
      const autoResolved = resolveModelSelection(cfg, {
        model: "cindy-proto/auto-claude",
        reasoningEffort: "provider-default"
      });
      expect(autoResolved.protocol).toBeUndefined();
      expect(autoResolved.api).toBe("chat");
      expect(autoResolved.provider).toBe("openai-compatible");

      // Clearing protocol with null restores automatic detection
      const cleared = applySingleProviderPatch(
        patched,
        {
          models: [
            { id: "claude-sonnet-4-6", input: ["text", "image"], protocol: null }
          ]
        },
        "models.providers.cindy-proto"
      );
      expect(cleared.models).toEqual([{ id: "claude-sonnet-4-6", input: ["text", "image"] }]);
      const cfgCleared = loadConfig(
        cfgDir,
        new MemoryJsonStore({
          models: {
            default: { model: "cindy-proto/claude-sonnet-4-6" },
            providers: { "cindy-proto": cleared }
          }
        })
      );
      const afterClear = resolveModelSelection(cfgCleared, {
        model: "cindy-proto/claude-sonnet-4-6",
        reasoningEffort: "provider-default"
      });
      expect(afterClear.protocol).toBeUndefined();
      expect(afterClear.api).toBe("messages");
      expect(afterClear.provider).toBe("anthropic");

      // Settings payload resolves omitted Cindy chat protocols to concrete protocols
      // (with native gemini falling back to "messages"), while leaving decision models unset.
      replaceCindyModelApis("cindy-proto", {
        "claude-sonnet-4-6": "messages",
        "openai/gpt-6.2-sol": "responses",
        "google/gemini-4-neon": "gemini",
        "deepseek-chat": "chat"
      });
      const cfgForPayload = loadConfig(
        cfgDir,
        new MemoryJsonStore({
          models: {
            default: { model: "cindy-proto/openai/gpt-6.2-sol" },
            providers: {
              "cindy-proto": {
                type: "cindy",
                models: [
                  { id: "claude-sonnet-4-6", input: ["text", "image"] },
                  { id: "openai/gpt-6.2-sol", input: ["text", "image"] },
                  { id: "google/gemini-4-neon", input: ["text", "image"] },
                  { id: "deepseek-chat", input: ["text"] },
                  { id: "judge-1", input: ["text"], kind: "decision" }
                ]
              }
            }
          }
        })
      );
      const settingsPayload = buildSettingsConfigPayload(false, { config: cfgForPayload });
      expect(
        settingsPayload.models.providers["cindy-proto"]?.models.map((m) => [m.id, m.protocol ?? null])
      ).toEqual([
        ["claude-sonnet-4-6", "messages"],
        ["openai/gpt-6.2-sol", "responses"],
        ["google/gemini-4-neon", "messages"],
        ["deepseek-chat", "chat"],
        ["judge-1", null]
      ]);
    } finally {
      replaceCindyModelApis("cindy-proto", null);
    }
  });
});

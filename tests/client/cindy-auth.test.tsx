import { describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { api } from "@/lib/api-paths";
import { CindyAuthBox } from "@/routes/settings/settings-cindy-auth";
import { AddModelsPanel } from "@/routes/settings/AddModelsPanel";
import { EditModelPanel } from "@/routes/settings/EditModelPanel";
import { buildModelsUpdateRequest, type ModelForm } from "@/routes/settings/provider-form";
import { ProvidersPane } from "@/routes/settings/ProvidersPane";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { CindyAuthSettings, SettingsConfigResponse } from "@shared/settings";
import { jsonResponse, withFetch, type FetchCall } from "../helpers/fetch.js";
import { mount, settleRounds, typeInto } from "../helpers/mount.js";

function click(el: HTMLElement | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.click();
  });
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | null {
  for (const btn of root.querySelectorAll("button")) {
    if (btn.textContent?.includes(text)) return btn as HTMLButtonElement;
  }
  return null;
}

function cnProviders() {
  return jsonResponse({
    ok: true,
    providers: { region: "cn", phone: true, email: false, social: ["wechat", "apple"], emailRequiresCaptcha: false }
  });
}

function pendingLogin(requestId: string, state: string) {
  return jsonResponse({
    ok: true, status: "pending", opened: true, requestId, realm: "cn",
    url: `https://auth.cindy.com.cn/api/auth/social/wechat/authorize?state=${state}`
  });
}

function personalBalance(credits: string) {
  return jsonResponse({
    ok: true,
    balance: {
      kind: "personal", available: credits, planCredits: credits, purchasedCredits: "0",
      promotionalCredits: "0", accountTier: "pro", observedAt: "2026-12-10T00:00:00.000Z"
    }
  });
}

function cindyConfig(providers: Record<string, unknown>): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired: false,
    models: {
      default: { model: "", reasoningEffort: "provider-default", modelFallbacks: [] },
      prices: { autoUpdate: true },
      providers
    },
    memory: { embedding: { model: "" } },
    agent: {
      modelOverrides: { manager: false, worker: false, personal: false },
      managerModel: { model: "", reasoningEffort: "provider-default" },
      managerModelFallbacks: [],
      workerModel: { model: "", reasoningEffort: "provider-default" },
      workerModelFallbacks: [],
      personalModel: { model: "", reasoningEffort: "provider-default" },
      personalModelFallbacks: []
    }
  } as unknown as SettingsConfigResponse;
}

describe("CindyAuthBox", () => {
  test("modal Personal CN phone login completes via select_account, closes dialog, and invokes onAuthenticated", async () => {
    let authedCount = 0;
    await withFetch(
      (call: FetchCall) => {
        if (call.url.startsWith(api.cindyAuthProviders("cn"))) return cnProviders();
        if (call.url === api.cindyAuthPhoneSend) {
          return jsonResponse({ ok: true, sent: true });
        }
        if (call.url === api.cindyAuthPhoneVerify) {
          return jsonResponse({
            ok: true,
            status: "select_account",
            providerName: "prv_cindy",
            realm: "cn",
            sessionId: "sess_1",
            accounts: [
              { id: "acc_p", kind: "personal", displayName: "Alex", email: "alex@example.test", orgName: null },
              { id: "acc_o", kind: "org", displayName: "Alex Work", email: "alex@acme.example.test", orgName: "Acme" }
            ]
          });
        }
        if (call.url === api.cindyAuthSelectAccount) {
          return jsonResponse({
            ok: true,
            status: "authenticated",
            providerName: "prv_cindy",
            realm: "cn",
            kind: "org",
            displayName: "Alex Work",
            email: "alex@acme.example.test",
            orgName: "Acme",
            accountTier: "",
            models: ["claude-sonnet-4-6", "gpt-5"]
          });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host, unmount } = mount(
          <CindyAuthBox
            providerName="prv_cindy"
            auth={{ status: "missing", configured: false }}
            canAuth
            onAuthenticated={() => {
              authedCount += 1;
            }}
            onSignedOut={() => {}}
          />
        );
        await settleRounds();

        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();

        const phoneInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Phone number"]');
        expect(phoneInput !== null).toBe(true);
        typeInto(phoneInput!, "13800138000");

        click(findButton(document.body, "Send code"));
        await settleRounds();

        const codeInput = document.body.querySelector<HTMLInputElement>('input[aria-label="SMS verification code"]');
        expect(codeInput !== null).toBe(true);
        typeInto(codeInput!, "123456");

        const form = codeInput!.closest("form")!;
        click(findButton(form, "Sign in"));
        await settleRounds();

        expect(document.body.textContent).toContain("Choose a Cindy account");
        expect(document.body.textContent).toContain("Alex Work");

        click(findButton(document.body, "Alex Work"));
        await settleRounds();

        expect(authedCount).toBe(1);
        const dialogPanel = document.body.querySelector('[data-slot="cindy-select-account"]');
        expect(dialogPanel === null).toBe(true);
        unmount();
      }
    );
  });

  test("Enterprise SSO discovers organization, starts browser login, and handles cancel", async () => {
    let cancelCalled = false;
    await withFetch(
      (call: FetchCall) => {
        if (call.url.startsWith(api.cindyAuthProviders("cn"))) return cnProviders();
        if (call.url === api.cindyAuthSsoDiscover) {
          return jsonResponse({
            ok: true,
            discovery: {
              region: "global",
              orgName: "Acme Corp",
              connections: [{ connectionId: "conn_okta", protocol: "oidc", connectionName: "Okta SSO" }]
            }
          });
        }
        if (call.url === api.cindyAuthBrowserStart) {
          return jsonResponse({
            ok: true,
            status: "pending",
            opened: true,
            requestId: "req_sso_1",
            url: "https://auth.cindy.app/api/auth/sso/conn_okta/authorize?state=abc",
            realm: "global"
          });
        }
        if (call.url === api.cindyAuthBrowserCancel) {
          cancelCalled = true;
          return jsonResponse({ ok: true, cancelled: true });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host, unmount } = mount(
          <CindyAuthBox
            providerName="prv_cindy"
            auth={{ status: "missing", configured: false }}
            canAuth
            onAuthenticated={() => {}}
            onSignedOut={() => {}}
          />
        );
        await settleRounds();

        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();

        click(findButton(document.body, "Enterprise SSO"));
        await settleRounds();

        const orgInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Organization domain or email"]');
        expect(orgInput !== null).toBe(true);
        typeInto(orgInput!, "acme.example.test");

        click(findButton(document.body, "Find organization"));
        await settleRounds();

        expect(document.body.textContent).toContain("Acme Corp");
        expect(document.body.textContent).toContain("Global");

        click(findButton(document.body, "Continue with Okta SSO"));
        await settleRounds();

        expect(document.body.textContent).toContain("Waiting for Okta SSO sign-in");
        expect(document.body.textContent).toContain("https://auth.cindy.app/api/auth/sso/conn_okta/authorize");

        click(findButton(document.body, "Cancel"));
        await settleRounds();

        expect(cancelCalled).toBe(true);
        unmount();
      }
    );
  });

  test("refused cancel during committed browser sign-in shows Finishing state and keeps dialog until done", async () => {
    await withFetch(
      (call: FetchCall) => {
        if (call.url.startsWith(api.cindyAuthProviders("cn"))) return cnProviders();
        if (call.url === api.cindyAuthBrowserStart) return pendingLogin("req_commit_1", "commit");
        if (call.url === api.cindyAuthBrowserCancel) {
          return jsonResponse({
            ok: true,
            cancelled: false,
            status: { status: "pending", providerName: "prv_cindy", realm: "cn", startedAt: "2026-12-10T00:00:00.000Z" }
          });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host, unmount } = mount(
          <CindyAuthBox
            providerName="prv_cindy"
            auth={{ status: "missing", configured: false }}
            canAuth
            onAuthenticated={() => {}}
            onSignedOut={() => {}}
          />
        );
        await settleRounds();

        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();

        click(findButton(document.body, "Continue with WeChat"));
        await settleRounds();
        expect(document.body.textContent).toContain("Waiting for WeChat sign-in");

        click(findButton(document.body, "Cancel"));
        await settleRounds();

        expect(document.body.textContent).toContain("Finishing sign-in");
        const cancelBtn = findButton(document.body, "Cancel");
        expect(cancelBtn?.disabled).toBe(true);

        // User can still dismiss the dialog while finishing without being trapped.
        click(findButton(document.body, "Close"));
        await settleRounds();
        const modalAfterClose = document.body.querySelector('[role="dialog"]');
        expect(modalAfterClose === null).toBe(true);
        unmount();
      }
    );
  });

  test("preserves completion and resets dialogOpen when settings SSE marks provider configured before next poll", async () => {
    let authedCount = 0;
    const cancelledIds: string[] = [];
    let setAuthExternal: ((next: CindyAuthSettings) => void) | null = null;

    function ControlledBox() {
      const [auth, setAuth] = useState<CindyAuthSettings>({ status: "missing", configured: false });
      setAuthExternal = setAuth;
      return (
        <CindyAuthBox
          providerName="prv_cindy"
          auth={auth}
          canAuth
          pollIntervalMs={5000}
          onAuthenticated={() => {
            authedCount += 1;
          }}
          onSignedOut={() => {
            setAuth({ status: "missing", configured: false });
          }}
        />
      );
    }

    await withFetch(
      (call: FetchCall) => {
        if (call.url.startsWith(api.cindyAuthProviders("cn"))) return cnProviders();
        if (call.url === api.cindyAuthBrowserStart) return pendingLogin("req_sse_1", "sse1");
        if (call.url === api.cindyAuthBrowserCancel) {
          const body = JSON.parse(String(call.init?.body)) as { requestId: string };
          cancelledIds.push(body.requestId);
          return jsonResponse({ ok: true, cancelled: true });
        }
        if (call.url === api.cindyBalance("prv_cindy")) return personalBalance("50");
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host, unmount } = mount(<ControlledBox />);
        await settleRounds();

        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();
        click(findButton(document.body, "Continue with WeChat"));
        await settleRounds();
        expect(document.body.textContent).toContain("Waiting for WeChat sign-in");

        // Simulate settings SSE refresh arriving before the next poll.
        act(() => {
          setAuthExternal?.({
            status: "authenticated",
            configured: true,
            realm: "cn",
            kind: "personal",
            displayName: "Alex",
            accountTier: "pro"
          });
        });
        await settleRounds();

        expect(authedCount).toBe(1);
        expect(cancelledIds).toEqual([]);
        expect(host.textContent).toContain("Alex");

        // Signing out afterwards must NOT unexpectedly reopen the sign-in dialog.
        click(findButton(host, "Sign out"));
        await settleRounds();
        const modal = document.body.querySelector('[role="dialog"]');
        expect(modal === null).toBe(true);
        unmount();
      }
    );
  });

  test.each([
    { cancel: "refused", requestId: "req_retry_1", state: "retry" },
    { cancel: "disconnected", requestId: "req_disconnect_1", state: "disc" }
  ])("continues polling after transient login errors when cancel is $cancel", async ({ cancel, requestId, state }) => {
    let pollCalls = 0;
    let cancelCalls = 0;
    let authedCount = 0;

    await withFetch(
      (call: FetchCall) => {
        if (call.url.startsWith(api.cindyAuthProviders("cn"))) return cnProviders();
        if (call.url === api.cindyAuthBrowserStart) return pendingLogin(requestId, state);
        if (call.url === api.cindyAuthBrowserStatus(requestId)) {
          pollCalls += 1;
          if (pollCalls <= 5) return Promise.reject(new Error("temporary connection loss"));
          return jsonResponse({
            ok: true,
            status: "authenticated",
            providerName: "prv_cindy",
            realm: "cn",
            kind: "personal",
            displayName: "Alex",
            email: "alex@example.test",
            orgName: "",
            accountTier: "pro",
            models: []
          });
        }
        if (call.url === api.cindyAuthBrowserCancel) {
          cancelCalls += 1;
          if (cancel === "disconnected") return Promise.reject(new Error("temporary connection loss"));
          return jsonResponse({
            ok: true,
            cancelled: false,
            status: { status: "pending", providerName: "prv_cindy", realm: "cn", startedAt: "2026-12-10T00:00:00.000Z" }
          });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host, unmount } = mount(
          <CindyAuthBox
            providerName="prv_cindy"
            auth={{ status: "missing", configured: false }}
            canAuth
            pollIntervalMs={5}
            onAuthenticated={() => {
              authedCount += 1;
            }}
            onSignedOut={() => {}}
          />
        );
        await settleRounds();

        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();
        click(findButton(document.body, "Continue with WeChat"));

        for (let i = 0; i < 40 && authedCount === 0; i += 1) {
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
          });
          await settleRounds();
        }

        expect(cancelCalls).toBe(1);
        expect(pollCalls).toBeGreaterThanOrEqual(6);
        expect(authedCount).toBe(1);
        unmount();
      }
    );
  });

  test("preserves original polling error when automatic recovery cancel returns cancelled status", async () => {
    await withFetch(
      (call: FetchCall) => {
        if (call.url.startsWith(api.cindyAuthProviders("cn"))) return cnProviders();
        if (call.url === api.cindyAuthBrowserStart) return pendingLogin("req_err_1", "err");
        if (call.url === api.cindyAuthBrowserStatus("req_err_1")) {
          return Promise.reject(new Error("gateway timeout"));
        }
        if (call.url === api.cindyAuthBrowserCancel) {
          return jsonResponse({
            ok: true,
            cancelled: true,
            status: { status: "failed", cancelled: true, error: "Cancelled" }
          });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host, unmount } = mount(
          <CindyAuthBox
            providerName="prv_cindy"
            auth={{ status: "missing", configured: false }}
            canAuth
            pollIntervalMs={5}
            onAuthenticated={() => {}}
            onSignedOut={() => {}}
          />
        );
        await settleRounds();

        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();
        click(findButton(document.body, "Continue with WeChat"));

        for (let i = 0; i < 40 && !document.body.querySelector('[data-slot="cindy-auth-error"]'); i += 1) {
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
          });
          await settleRounds();
        }

        const errEl = document.body.querySelector('[data-slot="cindy-auth-error"]');
        expect(errEl?.textContent).toContain("gateway timeout");
        unmount();
      }
    );
  });

  test("late phone verification after dialog close does not suppress a subsequent sign-in", async () => {
    let authedCount = 0;
    let verifyCalls = 0;
    let releaseFirstVerify: () => void = () => {};
    const waitFirstVerify = new Promise<void>((resolve) => {
      releaseFirstVerify = resolve;
    });

    function ControlledBox() {
      const [auth, setAuth] = useState<CindyAuthSettings>({ status: "missing", configured: false });
      return (
        <CindyAuthBox
          providerName="prv_cindy"
          auth={auth}
          canAuth
          onAuthenticated={() => {
            authedCount += 1;
            setAuth({
              status: "authenticated",
              configured: true,
              realm: "cn",
              kind: "personal",
              displayName: `Alex ${authedCount}`,
              accountTier: "pro"
            });
          }}
          onSignedOut={() => {
            setAuth({ status: "missing", configured: false });
          }}
        />
      );
    }

    await withFetch(
      async (call: FetchCall) => {
        if (call.url.startsWith(api.cindyAuthProviders("cn"))) return cnProviders();
        if (call.url === api.cindyAuthPhoneVerify) {
          verifyCalls += 1;
          if (verifyCalls === 1) await waitFirstVerify;
          return jsonResponse({
            ok: true,
            status: "authenticated",
            providerName: "prv_cindy",
            realm: "cn",
            kind: "personal",
            displayName: `Alex ${verifyCalls}`,
            email: "alex@example.test",
            orgName: "",
            accountTier: "pro",
            models: []
          });
        }
        if (call.url === api.cindyBalance("prv_cindy")) return personalBalance("10");
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host, unmount } = mount(<ControlledBox />);
        await settleRounds();

        // First sign-in: submit phone verification, then close modal before server responds.
        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();
        typeInto(document.body.querySelector<HTMLInputElement>('input[aria-label="Phone number"]')!, "13800138000");
        typeInto(document.body.querySelector<HTMLInputElement>('input[aria-label="SMS verification code"]')!, "111111");
        const firstForm = document.body.querySelector<HTMLInputElement>('input[aria-label="SMS verification code"]')!.closest("form")!;
        click(findButton(firstForm, "Sign in"));
        await settleRounds();

        click(findButton(document.body, "Close"));
        await settleRounds();

        // First verification finishes late while dialog is closed.
        releaseFirstVerify();
        await settleRounds();
        expect(authedCount).toBe(1);
        expect(host.textContent).toContain("Alex 1");

        // Sign out, reopen modal, and complete a second sign-in.
        click(findButton(host, "Sign out"));
        await settleRounds();
        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();
        typeInto(document.body.querySelector<HTMLInputElement>('input[aria-label="Phone number"]')!, "13800138000");
        typeInto(document.body.querySelector<HTMLInputElement>('input[aria-label="SMS verification code"]')!, "222222");
        const secondForm = document.body.querySelector<HTMLInputElement>('input[aria-label="SMS verification code"]')!.closest("form")!;
        click(findButton(secondForm, "Sign in"));
        await settleRounds();

        expect(authedCount).toBe(2);
        expect(host.textContent).toContain("Alex 2");
        const modal = document.body.querySelector('[role="dialog"]');
        expect(modal === null).toBe(true);
        unmount();
      }
    );
  });

  test("signed-in personal account loads balance and signs out", async () => {
    let signedOut = false;
    await withFetch(
      (call: FetchCall) => {
        if (call.url === api.cindyBalance("prv_cindy")) {
          return jsonResponse({
            ok: true,
            balance: {
              kind: "personal",
              available: "128.5",
              planCredits: "100",
              purchasedCredits: "28.5",
              promotionalCredits: "0",
              accountTier: "pro",
              observedAt: "2026-12-10T00:00:00.000Z"
            }
          });
        }
        if (call.url === api.cindyAuthLogout) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host } = mount(
          <CindyAuthBox
            providerName="prv_cindy"
            auth={{
              status: "authenticated",
              configured: true,
              realm: "cn",
              kind: "personal",
              displayName: "Alex",
              email: "alex@example.test",
              accountTier: "pro"
            }}
            canAuth
            onAuthenticated={() => {}}
            onSignedOut={() => {
              signedOut = true;
            }}
          />
        );
        await settleRounds();

        expect(host.textContent).toContain("Alex");
        expect(host.textContent).toContain("Personal · pro");
        expect(host.textContent).toContain("China");
        expect(host.textContent).toContain("128.5");
        expect(host.textContent).toContain("Plan: 100");
        expect(host.textContent).toContain("Purchased: 28.5");

        click(findButton(host, "Sign out"));
        await settleRounds();
        expect(signedOut).toBe(true);
      }
    );
  });

  test("signed-in org account displays budget progress and remaining quota", async () => {
    await withFetch(
      (call: FetchCall) => {
        if (call.url === api.cindyBalance("prv_org")) {
          return jsonResponse({
            ok: true,
            balance: {
              kind: "org",
              unlimited: false,
              spend: 42.5,
              maxBudget: 100,
              currency: "USD",
              budgetResetAt: "2026-12-31T00:00:00.000Z",
              todaySpend: 3.25,
              dailyLimitEnabled: true,
              orgName: "Acme Corp"
            }
          });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host } = mount(
          <CindyAuthBox
            providerName="prv_org"
            auth={{
              status: "authenticated",
              configured: true,
              realm: "global",
              kind: "org",
              displayName: "Sam",
              email: "sam@acme.example.test",
              orgName: "Acme Corp"
            }}
            canAuth
            onAuthenticated={() => {}}
            onSignedOut={() => {}}
          />
        );
        await settleRounds();

        expect(host.textContent).toContain("Organization quota");
        expect(host.textContent).toContain("Organization · Acme Corp");
        expect(host.textContent).toContain("$42.50 / $100.00 used");
        expect(host.textContent).not.toContain("$57.50 left");
        expect(host.textContent).toContain("58% left");
        // Daily soft limit = ($100 / 30) * 4.5 = $15.00 -> 78% left (no redundant currency-left line).
        const dailyBlock = host.querySelector<HTMLElement>('[data-slot="cindy-daily-quota"]');
        expect(dailyBlock !== null).toBe(true);
        expect(dailyBlock!.textContent).toContain("Today");
        expect(dailyBlock!.textContent).toContain("soft limit");
        expect(dailyBlock!.textContent).toContain("78% left");
        expect(dailyBlock!.textContent).not.toContain("$11.75 left");
        expect(dailyBlock!.textContent).toContain("$3.25 / $15.00 used");
      }
    );

    await withFetch(
      (call: FetchCall) => {
        if (call.url === api.cindyBalance("prv_org_over")) {
          return jsonResponse({
            ok: true,
            balance: {
              kind: "org",
              unlimited: false,
              spend: 42.5,
              maxBudget: 100,
              currency: "USD",
              budgetResetAt: null,
              todaySpend: 16.25,
              dailyLimitEnabled: true,
              orgName: "Acme Corp"
            }
          });
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host } = mount(
          <CindyAuthBox
            providerName="prv_org_over"
            auth={{
              status: "authenticated",
              configured: true,
              realm: "global",
              kind: "org",
              displayName: "Sam",
              email: "sam@acme.example.test",
              orgName: "Acme Corp"
            }}
            canAuth
            onAuthenticated={() => {}}
            onSignedOut={() => {}}
          />
        );
        await settleRounds();

        const dailyBlock = host.querySelector<HTMLElement>('[data-slot="cindy-daily-quota"]');
        expect(dailyBlock !== null).toBe(true);
        expect(dailyBlock!.textContent).toContain("Soft limit reached");
        expect(dailyBlock!.textContent).toContain("$16.25 / $15.00 used");
        expect(dailyBlock!.textContent).toContain("+$1.25 over");
      }
    );
  });

  test("ProvidersPane renders signed-in Cindy provider without Check button or API key field", async () => {
    const config = {
      ok: true,
      restartRequired: false,
      models: {
        default: { model: "prv_cindy/claude-sonnet-4-6", reasoningEffort: "provider-default", modelFallbacks: [] },
        prices: { autoUpdate: true },
        providers: {
          prv_cindy: {
            name: "Cindy",
            type: "cindy",
            baseURL: "",
            billing: "plan",
            models: [{ id: "claude-sonnet-4-6", input: ["text", "image"] }],
            apiKeyConfigured: true,
            cindyAuth: {
              status: "authenticated",
              configured: true,
              realm: "cn",
              kind: "personal",
              displayName: "Alex",
              accountTier: "pro"
            }
          }
        }
      },
      memory: { embedding: { model: "" } },
      agent: {
        modelOverrides: { manager: false, worker: false, personal: false },
        managerModel: { model: "", reasoningEffort: "provider-default" },
        managerModelFallbacks: [],
        workerModel: { model: "", reasoningEffort: "provider-default" },
        workerModelFallbacks: [],
        personalModel: { model: "", reasoningEffort: "provider-default" },
        personalModelFallbacks: []
      }
    } as unknown as SettingsConfigResponse;

    await withFetch(
      (call: FetchCall) => {
        if (call.url === api.settingsConfig) return jsonResponse(config);
        if (call.url === api.cindyBalance("prv_cindy")) {
          return jsonResponse({
            ok: true,
            balance: {
              kind: "personal",
              available: "99",
              planCredits: "99",
              purchasedCredits: "0",
              promotionalCredits: "0",
              observedAt: "2026-12-10T00:00:00.000Z"
            }
          });
        }
        return jsonResponse({ ok: true, providerName: "prv_cindy", providerType: "cindy", source: "plan", cached: false, models: [] });
      },
      async () => {
        const { host } = mount(
          <SettingsConfigProvider>
            <ProvidersPane />
          </SettingsConfigProvider>,
          { path: "/settings?tab=providers&provider=prv_cindy" }
        );
        await settleRounds();
        // The account lives on the Connection tab.
        click([...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith("Connection"))!);
        await settleRounds();

        expect(host.textContent).toContain("Cindy");
        expect(host.textContent).toContain("Account balance");
        expect(host.textContent).toContain("99");
        expect(findButton(host, "Check") === null).toBe(true);
        const baseUrlInput = host.querySelector('input[aria-label="Base URL"]');
        expect(baseUrlInput === null).toBe(true);
      }
    );
  });

  test("ProvidersPane auto-saves an unsaved Cindy provider on Sign in to Cindy and keeps it on close", async () => {
    const createdBodies: Array<Record<string, unknown>> = [];
    const providerAuthUrls: string[] = [];
    let providers: Record<string, unknown> = {};

    await withFetch(
      (call: FetchCall) => {
        if (call.url === api.settingsConfig) return jsonResponse(cindyConfig(providers));
        if (call.url === api.settingsProviders && call.init?.method === "POST") {
          const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
          createdBodies.push(body);
          providers = {
            ...providers,
            prv_cindy_new: {
              name: body.name,
              type: "cindy",
              baseURL: "",
              proxy: body.proxy,
              billing: body.billing ?? "plan",
              models: [],
              apiKeyConfigured: false,
              cindyAuth: { status: "missing", configured: false }
            }
          };
          return jsonResponse({
            ok: true,
            id: "prv_cindy_new",
            provider: providers.prv_cindy_new,
            config: cindyConfig(providers)
          });
        }
        if (call.url.startsWith(api.cindyAuthProviders("cn"))) {
          providerAuthUrls.push(call.url);
          return cnProviders();
        }
        if (call.url.endsWith("/check")) {
          return jsonResponse({ ok: true, result: "unchecked", reason: "no-key", checkedAt: "2026-12-10T00:00:00.000Z" });
        }
        return jsonResponse({ ok: true, providerName: "prv_cindy_new", providerType: "cindy", source: "plan", cached: false, models: [] });
      },
      async () => {
        const { host, unmount } = mount(
          <SettingsConfigProvider>
            <ProvidersPane />
          </SettingsConfigProvider>,
          { path: "/settings?tab=providers" }
        );
        await settleRounds();

        click(host.querySelector<HTMLButtonElement>('[aria-label="Add provider"]'));
        await settleRounds();
        click(findButton(document.body, "Cindy"));
        await settleRounds();

        const signInBtn = findButton(host, "Sign in to Cindy");
        expect(signInBtn !== null).toBe(true);
        expect(signInBtn!.disabled).toBe(false);
        expect(host.textContent).toContain("Not signed in");

        const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Provider name"]');
        expect(nameInput !== null).toBe(true);
        typeInto(nameInput!, "Team Cindy");

        click(signInBtn);
        await settleRounds();

        expect(createdBodies).toHaveLength(1);
        expect(createdBodies[0]).toMatchObject({ name: "Team Cindy", type: "cindy" });
        expect(document.body.querySelector('[role="dialog"]') !== null).toBe(true);
        expect(providerAuthUrls).toContain(api.cindyAuthProviders("cn", "prv_cindy_new"));

        // Closing the dialog keeps the saved provider; reopening does not create a second provider.
        click(findButton(document.body, "Close"));
        await settleRounds();
        expect(document.body.querySelector('[role="dialog"]') === null).toBe(true);

        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();
        expect(createdBodies).toHaveLength(1);
        expect(document.body.querySelector('[role="dialog"]') !== null).toBe(true);
        unmount();
      }
    );
  });

  test("ProvidersPane blocks Sign in to Cindy inline when an unsaved Cindy card has an invalid name", async () => {
    let createCalls = 0;

    const emptyConfig = cindyConfig({});

    await withFetch(
      (call: FetchCall) => {
        if (call.url === api.settingsConfig) return jsonResponse(emptyConfig);
        if (call.url === api.settingsProviders && call.init?.method === "POST") {
          createCalls += 1;
          return jsonResponse({ ok: false, error: "unexpected" }, 500);
        }
        return jsonResponse({ ok: true });
      },
      async () => {
        const { host, unmount } = mount(
          <SettingsConfigProvider>
            <ProvidersPane />
          </SettingsConfigProvider>,
          { path: "/settings?tab=providers" }
        );
        await settleRounds();

        click(host.querySelector<HTMLButtonElement>('[aria-label="Add provider"]'));
        await settleRounds();
        click(findButton(document.body, "Cindy"));
        await settleRounds();

        const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Provider name"]');
        typeInto(nameInput!, "   ");

        click(findButton(host, "Sign in to Cindy"));
        await settleRounds();

        expect(createCalls).toBe(0);
        expect(document.body.querySelector('[role="dialog"]') === null).toBe(true);
        const errorEl = host.querySelector('[data-slot="inline-error"]');
        expect(errorEl !== null).toBe(true);
        expect(errorEl!.textContent).toContain("Provider name");
        unmount();
      }
    );
  });

  test("CindyAuthBox ignores onPrepareAuth completion if unmounted while saving", async () => {
    let resolvePrepare!: (id: string | null) => void;
    const onPrepareAuth = () =>
      new Promise<string | null>((resolve) => {
        resolvePrepare = resolve;
      });

    const { host, unmount } = mount(
      <CindyAuthBox
        providerName=""
        auth={{ status: "missing", configured: false }}
        canAuth
        onPrepareAuth={onPrepareAuth}
        onAuthenticated={() => {}}
        onSignedOut={() => {}}
      />
    );
    await settleRounds();

    click(findButton(host, "Sign in to Cindy"));
    await settleRounds();
    expect(findButton(host, "Saving…")?.disabled).toBe(true);

    unmount();
    await act(async () => {
      resolvePrepare("prv_cindy_late");
      await Promise.resolve();
    });
    expect(document.body.querySelector('[role="dialog"]') === null).toBe(true);
  });

  test("Cindy Add models marks catalog decision models and preserves kind='decision' on save", async () => {
    let saved: ModelForm[] = [];
    const { unmount } = mount(
      <AddModelsPanel
        providerName="Cindy"
        providerType="cindy"
        catalog={{
          source: "plan",
          models: [
            { id: "deepseek-chat", input: ["text"], supportsReasoning: false },
            { id: "typesafe/jev-1.14", input: ["text"], supportsReasoning: false, kind: "decision" }
          ]
        }}
        existingModels={[]}
        inUseById={new Map()}
        locked={false}
        onRefresh={() => {}}
        onCancel={() => {}}
        onSave={async (next) => { saved = next; }}
      />
    );
    await settleRounds();

    const decRow = document.body.querySelector<HTMLElement>('[data-catalog-item="typesafe/jev-1.14"]');
    expect(decRow !== null).toBe(true);
    expect(decRow!.textContent).toContain("Decision");

    const checkbox = decRow!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    click(checkbox);
    await settleRounds();
    click(findButton(document.body, "Add 1 model"));
    await settleRounds();

    expect(saved).toHaveLength(1);
    expect(saved[0]?.modelId).toBe("typesafe/jev-1.14");
    expect(saved[0]?.kind).toBe("decision");

    const payload = buildModelsUpdateRequest({ type: "cindy" }, saved);
    expect(payload.models).toEqual([
      { id: "typesafe/jev-1.14", input: ["text"], supportsReasoning: false, kind: "decision" }
    ]);
    unmount();
  });

  test("Cindy model settings expose Chat/Decision kind toggle and hide manual Protocol for decision models", async () => {
    const saved: ModelForm[] = [];
    const { unmount } = mount(
      <EditModelPanel
        model={{
          id: "m1",
          modelId: "typesafe/jev-1.14",
          input: ["text"],
          supportsReasoning: false,
          protocol: "chat",
          kind: "chat"
        }}
        providerType="cindy"
        providerName="cindy"
        providerLabel="Cindy"
        declared={undefined}
        locked={false}
        onCancel={() => {}}
        onSave={async (next) => { saved.push(next); }}
      />
    );
    await settleRounds();

    const editor = () => document.body.querySelector('[data-slot="model-editor"]')!;
    const dialogText = editor().textContent ?? "";
    expect(dialogText).toContain("Kind");
    expect(dialogText).toContain("Decision model");
    const protocolGroup = editor().querySelector('[aria-label="Protocol"]');
    expect(protocolGroup !== null).toBe(true);
    expect(protocolGroup!.textContent).not.toContain("Auto");

    const decisionBtn = [...editor().querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.includes("Decision model")
    )!;
    click(decisionBtn);
    await settleRounds();
    expect(editor().querySelector('[aria-label="Protocol"]') === null).toBe(true);
    click(findButton(document.body, "Save"));
    await settleRounds();

    expect(saved.map((m) => m.kind)).toEqual(["decision"]);
    unmount();
  });
});

import { describe, expect, test } from "bun:test";
import {
  buildCreateProviderRequest,
  buildModelsUpdateRequest,
  buildProvidersPatch,
  buildUpdateProviderRequest,
  resolveProviderProxyUpdate,
  makeNewProvider,
  type ModelForm,
  type ProviderCard,
  type ProviderForm,
  providerFormsFromConfig,
  PROVIDER_DISPLAY_NAME_ERROR,
  providerStatus
} from "@/routes/settings/provider-form";
import {
  embeddingModelRefOptions,
  modelMenuGroups,
  modelRefOptions
} from "@/routes/settings/routing-form";
import type { SettingsConfigResponse } from "@shared/settings";

let seq = 0;
const nextId = () => `id-${++seq}`;

function makeModel(overrides: Partial<ModelForm> = {}): ModelForm {
  return {
    id: nextId(),
    modelId: "gpt-5",
    input: ["text"],
    supportsReasoning: true,
    protocol: "responses",
    kind: "chat",
    ...overrides
  };
}

function makeForm(overrides: Partial<ProviderForm> = {}): ProviderForm {
  return {
    id: nextId(),
    originalName: "openai",
    name: "openai",
    type: "openai",
    baseURL: "https://api.openai.com/v1",
    organizationId: "",
    proxyMode: "system",
    proxy: "",
    proxyAuthConfigured: false,
    clearProxyAuth: false,
    serviceTier: "",
    billing: "usage",
    models: [makeModel()],
    apiKey: "",
    clearApiKey: false,
    configured: true,
    auth: undefined,
    acpPreset: "custom",
    acpCommand: "",
    acpArgs: "",
    acpAppDataDir: "",
    acpModelProvider: "",
    acpClientName: "",
    acpEnv: "",
    quotaPauseBelowPercent: "",
    ...overrides
  };
}

/** A card whose form and baseline share content (a clean, saved card). */
function cleanCard(overrides: Partial<ProviderForm> = {}): ProviderCard {
  const form = makeForm(overrides);
  return { form, baseline: { ...form, models: form.models.map((m) => ({ ...m })) } };
}

describe("buildProvidersPatch whole-set semantics", () => {
  test("a new provider named like a saved one throws", () => {
    const a = cleanCard({ originalName: "openai", name: "openai" });
    const b: ProviderCard = { form: makeForm({ originalName: "", name: "openai", type: "custom" }), baseline: null };
    expect(() => buildProvidersPatch([a, b], { savedId: b.form.id })).toThrow(
      "Duplicate provider name: openai"
    );
  });
});

describe("model protocol round trip", () => {
  test("a custom provider's model keeps its protocol through the form into the patch; responses and other types send none", () => {
    const config = {
      models: {
        providers: {
          proxy: {
            type: "custom",
            baseURL: "http://127.0.0.1:9/v1",
            models: [
              { id: "model-a", input: ["text"], protocol: "messages" },
              { id: "model-b", input: ["text"], protocol: "chat" },
              { id: "model-c", input: ["text"] }
            ],
            apiKeyConfigured: true
          },
          direct: {
            type: "openai",
            baseURL: "https://api.openai.com/v1",
            models: [{ id: "model-d", input: ["text"] }],
            apiKeyConfigured: true
          }
        }
      }
    } as unknown as SettingsConfigResponse;
    const cards = providerFormsFromConfig(config).map((form) => ({ form, baseline: { ...form } }));
    const direct = cards.find((card) => card.form.name === "direct")!;
    // A protocol on a type that has one API is never sent, even if a form held one.
    direct.form = { ...direct.form, models: direct.form.models.map((model) => ({ ...model, protocol: "chat" as const })) };
    const patch = buildProvidersPatch(cards, { savedId: direct.form.id });
    expect(patch.models!.providers!.proxy!.models!.map((m) => [m.id, m.protocol ?? null])).toEqual([
      ["model-a", "messages"],
      ["model-b", "chat"],
      ["model-c", null]
    ]);
    expect(patch.models!.providers!.direct!.models![0]!.protocol).toBeUndefined();
  });

  test("Cindy models load omitted protocol to concrete fallback (gemini -> messages) and always send concrete protocols", () => {
    const config = {
      models: {
        providers: {
          cindy: {
            type: "cindy",
            baseURL: "",
            models: [
              { id: "claude-sonnet-4-6", input: ["text", "image"] },
              { id: "google/gemini-4-neon", input: ["text", "image"] },
              { id: "deepseek-chat", input: ["text"], protocol: "responses" },
              { id: "gpt-5", input: ["text"], protocol: "chat" },
              { id: "qwen-max", input: ["text"], protocol: "messages" }
            ],
            apiKeyConfigured: true
          }
        }
      }
    } as unknown as SettingsConfigResponse;

    const cards = providerFormsFromConfig(config).map((form) => ({ form, baseline: { ...form } }));
    const cindyCard = cards[0]!;
    expect(cindyCard.form.models.map((m) => [m.modelId, m.protocol])).toEqual([
      ["claude-sonnet-4-6", "messages"],
      ["google/gemini-4-neon", "messages"],
      ["deepseek-chat", "responses"],
      ["gpt-5", "chat"],
      ["qwen-max", "messages"]
    ]);

    const patch = buildProvidersPatch(cards, { savedId: cindyCard.form.id });
    expect(patch.models!.providers!.cindy!.models!.map((m) => [m.id, m.protocol ?? null])).toEqual([
      ["claude-sonnet-4-6", "messages"],
      ["google/gemini-4-neon", "messages"],
      ["deepseek-chat", "responses"],
      ["gpt-5", "chat"],
      ["qwen-max", "messages"]
    ]);

    const editedForm = {
      ...cindyCard.form,
      models: cindyCard.form.models.map((m) =>
        m.modelId === "claude-sonnet-4-6" ? { ...m, protocol: "responses" as const } : m
      )
    };
    const { body, renameOnly } = buildUpdateProviderRequest(editedForm, cindyCard.baseline);
    expect(renameOnly).toBe(false);
    expect(body.models!.map((m) => [m.id, m.protocol ?? null])).toEqual([
      ["claude-sonnet-4-6", "responses"],
      ["google/gemini-4-neon", "messages"],
      ["deepseek-chat", "responses"],
      ["gpt-5", "chat"],
      ["qwen-max", "messages"]
    ]);
    const modelsReq = buildModelsUpdateRequest(cindyCard.baseline, editedForm.models);
    expect(modelsReq.models!.map((m) => [m.id, m.protocol ?? null])).toEqual([
      ["claude-sonnet-4-6", "responses"],
      ["google/gemini-4-neon", "messages"],
      ["deepseek-chat", "responses"],
      ["gpt-5", "chat"],
      ["qwen-max", "messages"]
    ]);
  });
});

describe("model kind round trip", () => {
  test("a custom provider's decision model stays one when another provider is saved; other types send none", () => {
    const config = {
      models: {
        providers: {
          proxy: {
            type: "custom",
            baseURL: "http://127.0.0.1:9/v1",
            models: [{ id: "vendor/judge-1", input: ["text"], kind: "decision" }, { id: "model-c", input: ["text"] }],
            apiKeyConfigured: true
          },
          direct: { type: "openai", baseURL: "https://api.openai.com/v1", models: [{ id: "model-d", input: ["text"] }], apiKeyConfigured: true }
        }
      }
    } as unknown as SettingsConfigResponse;
    const cards = providerFormsFromConfig(config).map((form) => ({ form, baseline: { ...form } }));
    const direct = cards.find((card) => card.form.name === "direct")!;
    // A kind on a type that cannot serve one is never sent, even if a form held one.
    direct.form = { ...direct.form, baseURL: "https://other.example/v1", models: direct.form.models.map((model) => ({ ...model, kind: "decision" as const })) };
    const patch = buildProvidersPatch(cards, { savedId: direct.form.id });
    expect(patch.models!.providers!.proxy!.models!.map((m) => [m.id, m.kind ?? null])).toEqual([
      ["vendor/judge-1", "decision"],
      ["model-c", null]
    ]);
    expect(patch.models!.providers!.direct!.models![0]!.kind).toBeUndefined();
  });
});

describe("providerStatus", () => {
  const signedIn = { status: "authenticated" as const, configured: true, accountId: "a", email: "e" };
  const at = "2026-01-01T00:00:00.000Z";

  test("Codex reflects the current sign-in state", () => {
    const status = (auth: ProviderForm["auth"]) => providerStatus(cleanCard({ type: "codex", auth }), undefined);
    expect(status(signedIn)).toBe("signed-in");
    expect(status({ ...signedIn, status: "reauth", configured: false })).toBe("reauth");
    expect(status({ ...signedIn, status: "noPlan", configured: false })).toBe("reauth");
    expect(status(undefined)).toBe("signed-out");
  });

  test("only a connection check can confirm a saved key works", () => {
    const ready = { phase: "done", check: { result: "ready", modelCount: 3, checkedAt: at }, connection: "" } as const;
    expect(providerStatus({ form: makeForm({ configured: true }), baseline: null }, undefined)).toBe("not-saved");
    expect(providerStatus(cleanCard({ configured: false }), ready)).toBe("no-key");
    expect(providerStatus(cleanCard(), undefined)).toBe("key-saved");
    expect(providerStatus(cleanCard(), { phase: "checking", connection: "" })).toBe("checking");
    expect(providerStatus(cleanCard(), ready)).toBe("ready");
    expect(providerStatus(cleanCard(), {
      phase: "done", check: { result: "failed", message: "401 Unauthorized", checkedAt: at }, connection: ""
    })).toBe("failed");
  });
});

describe("makeNewProvider", () => {
  test("numbering skips taken suffixes and ignores unrelated names", () => {
    const openai2 = makeForm({ name: "openai-2" });
    const google = makeForm({ name: "google", type: "google" });
    expect(makeNewProvider([openai2, google], "openai").name).toBe("openai");
    const openai = makeForm({ name: "openai" });
    expect(makeNewProvider([openai, openai2, google], "openai").name).toBe("openai-3");
  });
});

describe("model price round trip", () => {
  test("a model's price stays with it when another provider or model is saved", () => {
    const config = {
      models: {
        providers: {
          gw: {
            type: "custom",
            baseURL: "https://gw.example.test/v1",
            billing: "usage",
            models: [
              { id: "openai/gpt-6.1-sol", input: ["text"], price: { as: "litellm:gpt-6.1-sol" } },
              { id: "local-model", input: ["text"], price: { input: 3, output: 15 } },
              { id: "plain", input: ["text"] }
            ],
            apiKeyConfigured: true
          }
        }
      }
    } as unknown as SettingsConfigResponse;
    const cards = providerFormsFromConfig(config).map((form) => ({ form, baseline: { ...form } }));
    const gw = cards[0]!;
    gw.form = { ...gw.form, models: gw.form.models.map((m) => (m.modelId === "plain" ? { ...m, supportsReasoning: false } : m)) };
    const patch = buildProvidersPatch(cards, { savedId: gw.form.id });
    expect(patch.models!.providers!.gw!.models!.map((m) => [m.id, m.price ?? null])).toEqual([
      ["openai/gpt-6.1-sol", { as: "litellm:gpt-6.1-sol" }],
      ["local-model", { input: 3, output: 15 }],
      ["plain", null]
    ]);
  });
});

describe("model contextWindowTokens round trip", () => {
  test("a native chat model's contextWindowTokens stays across saves and strips commas, while blank or non-chat omits it", () => {
    const config = {
      models: {
        providers: {
          gw: {
            type: "custom",
            baseURL: "https://gw.example.test/v1",
            billing: "usage",
            models: [
              { id: "small", input: ["text"], contextWindowTokens: 128_000 },
              { id: "plain", input: ["text"] },
              { id: "embed", input: ["text"], kind: "embedding" }
            ],
            apiKeyConfigured: true
          }
        }
      }
    } as unknown as SettingsConfigResponse;
    const cards = providerFormsFromConfig(config).map((form) => ({ form, baseline: { ...form } }));
    const gw = cards[0]!;
    gw.form = {
      ...gw.form,
      models: gw.form.models.map((m) => (m.modelId === "plain" ? { ...m, contextWindowTokens: "200,000" } : m))
    };
    const patch = buildProvidersPatch(cards, { savedId: gw.form.id });
    expect(patch.models!.providers!.gw!.models!.map((m) => [m.id, m.contextWindowTokens ?? null])).toEqual([
      ["small", 128_000],
      ["plain", 200_000],
      ["embed", null]
    ]);
  });
});

describe("model cache lifetime round trip", () => {
  test("ACP provider args containing spaces and quotes round-trip losslessly across saves", () => {
    const config = {
      models: {
        providers: {
          customacp: {
            type: "acp",
            baseURL: "",
            billing: "plan",
            models: [{ id: "acp-1", input: ["text"] }],
            apiKeyConfigured: true,
            acp: {
              preset: "custom",
              command: "/tmp/Agent CLI/bin",
              args: ["/tmp/Agent CLI/index.ts", "--label", "two words", '--quote="hi"'],
              env: { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "127.0.0.1,localhost" }
            }
          },
          openai: {
            type: "openai",
            baseURL: "https://api.openai.com/v1",
            billing: "usage",
            models: [{ id: "gpt-5", input: ["text"] }],
            apiKeyConfigured: true
          }
        }
      }
    } as unknown as SettingsConfigResponse;

    const forms = providerFormsFromConfig(config);
    const cards: ProviderCard[] = forms.map((form) => ({ form, baseline: { ...form, models: [...form.models] } }));
    const openaiCard = cards.find((c) => c.form.name === "openai")!;
    const patch = buildProvidersPatch(cards, { savedId: openaiCard.form.id });
    expect(patch.models!.providers!.customacp!.acp?.args).toEqual([
      "/tmp/Agent CLI/index.ts",
      "--label",
      "two words",
      '--quote="hi"'
    ]);
    expect(patch.models!.providers!.customacp!.acp?.env).toEqual({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost"
    });

    // Clearing env emits env: {} so server removes previously saved env vars.
    const acpCard = cards.find((c) => c.form.name === "customacp")!;
    const clearedPatch = buildProvidersPatch(
      cards.map((c) => (c.form.id === acpCard.form.id ? { ...c, form: { ...c.form, acpEnv: "" } } : c)),
      { savedId: acpCard.form.id }
    );
    expect(clearedPatch.models!.providers!.customacp!.acp?.env).toEqual({});

    // Reserved or malformed env lines fail validation before sending.
    expect(() =>
      buildProvidersPatch(
        cards.map((c) => (c.form.id === acpCard.form.id ? { ...c, form: { ...c.form, acpEnv: "HOME=/tmp/fake" } } : c)),
        { savedId: acpCard.form.id }
      )
    ).toThrow(/HOME cannot be overridden/);
    expect(() =>
      buildProvidersPatch(
        cards.map((c) => (c.form.id === acpCard.form.id ? { ...c, form: { ...c.form, acpEnv: "NOT_A_PAIR" } } : c)),
        { savedId: acpCard.form.id }
      )
    ).toThrow(/KEY=VALUE/);
  });
});

describe("provider CRUD request builders", () => {
  test("buildCreateProviderRequest accepts Unicode display names and rejects blank/control/overlong names", () => {
    const form = makeForm({ originalName: "", name: "  公司 OpenAI 代理  " });
    expect(buildCreateProviderRequest(form)).toMatchObject({
      name: "公司 OpenAI 代理",
      type: "openai",
      baseURL: "https://api.openai.com/v1"
    });
    expect(() => buildCreateProviderRequest(makeForm({ originalName: "", name: "   " }))).toThrow(PROVIDER_DISPLAY_NAME_ERROR);
    expect(() => buildCreateProviderRequest(makeForm({ originalName: "", name: "line1\nline2" }))).toThrow(PROVIDER_DISPLAY_NAME_ERROR);
    expect(() => buildCreateProviderRequest(makeForm({ originalName: "", name: "a".repeat(61) }))).toThrow(PROVIDER_DISPLAY_NAME_ERROR);
  });

});

describe("provider proxy form helpers", () => {
  test("buildCreateProviderRequest and buildUpdateProviderRequest preserve saved proxy credentials unless replaced or cleared", () => {
    const created = buildCreateProviderRequest(
      makeForm({ originalName: "", name: "OpenAI", proxyMode: "custom", proxy: "socks5://user:pass@127.0.0.1:1080" })
    );
    expect(created.proxy).toBe("socks5://user:pass@127.0.0.1:1080");

    const directCreated = buildCreateProviderRequest(
      makeForm({ originalName: "", name: "Direct", proxyMode: "direct" })
    );
    expect(directCreated.proxy).toBe("direct");

    const baseline = makeForm({
      originalName: "prv_1",
      name: "Work",
      proxyMode: "custom",
      proxy: "socks5://127.0.0.1:1080",
      proxyAuthConfigured: true
    });

    // Unrelated baseURL edit omits proxy so server keeps stored credentials.
    const editedUrl = buildUpdateProviderRequest({ ...baseline, baseURL: "https://other.example/v1" }, baseline);
    expect(editedUrl.renameOnly).toBe(false);
    expect(editedUrl.body.proxy).toBeUndefined();

    // Clearing credentials sends the sanitized URL so server removes auth.
    const clearedAuth = buildUpdateProviderRequest({ ...baseline, clearProxyAuth: true }, baseline);
    expect(clearedAuth.renameOnly).toBe(false);
    expect(clearedAuth.body.proxy).toBe("socks5://127.0.0.1:1080");

    // Switching back to system sends empty string so server clears saved proxy.
    const toSystem = buildUpdateProviderRequest({ ...baseline, proxyMode: "system" }, baseline);
    expect(toSystem.renameOnly).toBe(false);
    expect(toSystem.body.proxy).toBe("");

    // Switching to direct sends "direct".
    const toDirect = buildUpdateProviderRequest({ ...baseline, proxyMode: "direct" }, baseline);
    expect(toDirect.body.proxy).toBe("direct");

    // Typing new credentials sends the new URL verbatim.
    const replacedAuth = buildUpdateProviderRequest(
      { ...baseline, proxy: "socks5://u2:p2@127.0.0.1:1080" },
      baseline
    );
    expect(replacedAuth.body.proxy).toBe("socks5://u2:p2@127.0.0.1:1080");

    // ACP never emits proxy.
    expect(
      resolveProviderProxyUpdate({ type: "acp", proxyMode: "custom", proxy: "socks5://127.0.0.1:1080" }, null)
    ).toBeUndefined();
  });
});

describe("disabled model round trip and picker filtering", () => {
  test("enabled=false round-trips through forms and hides models from routing and embedding pickers unless already selected", () => {
    const config = {
      models: {
        providers: {
          gw: {
            type: "custom",
            baseURL: "https://gw.example/v1",
            models: [
              { id: "chat-on", input: ["text"] },
              { id: "chat-off", input: ["text"], enabled: false, protocol: "messages" },
              { id: "dec-on", input: ["text"], kind: "decision" },
              { id: "dec-off", input: ["text"], kind: "decision", enabled: false },
              { id: "emb-on", input: ["text"], kind: "embedding" },
              { id: "emb-off", input: ["text"], kind: "embedding", enabled: false }
            ],
            apiKeyConfigured: true
          }
        }
      }
    } as unknown as SettingsConfigResponse;

    const forms = providerFormsFromConfig(config);
    const gwForm = forms[0]!;
    expect(gwForm.models.map((m) => [m.modelId, m.enabled ?? true])).toEqual([
      ["chat-on", true],
      ["chat-off", false],
      ["dec-on", true],
      ["dec-off", false],
      ["emb-on", true],
      ["emb-off", false]
    ]);

    const modelsReq = buildModelsUpdateRequest(gwForm, gwForm.models);
    expect(modelsReq.models!.map((m) => [m.id, m.enabled ?? true, m.protocol ?? null])).toEqual([
      ["chat-on", true, null],
      ["chat-off", false, "messages"],
      ["dec-on", true, null],
      ["dec-off", false, null],
      ["emb-on", true, null],
      ["emb-off", false, null]
    ]);

    expect(modelRefOptions(config).map((o) => o.value)).toEqual(["gw/chat-on"]);
    expect(modelRefOptions(config, "gw/chat-off").map((o) => o.value)).toEqual(["gw/chat-off", "gw/chat-on"]);
    expect(embeddingModelRefOptions(config).options.map((o) => o.value)).toEqual(["gw/emb-on"]);
    expect(embeddingModelRefOptions(config, "gw/emb-off").options.map((o) => o.value)).toEqual(["gw/emb-off", "gw/emb-on"]);
    expect(modelMenuGroups(config, new Set()).flatMap((g) => g.models.map((m) => m.ref))).toEqual(["gw/chat-on"]);
    expect(modelMenuGroups(config, new Set(), "gw/chat-off").flatMap((g) => g.models.map((m) => m.ref))).toEqual(["gw/chat-on", "gw/chat-off"]);
    expect(modelMenuGroups(config, new Set(), undefined, { decisionsOnly: true }).flatMap((g) => g.models.map((m) => m.ref))).toEqual(["gw/dec-on"]);
  });
});

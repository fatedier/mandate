import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { api } from "@/lib/api-paths";
import { RoutingPane } from "@/routes/settings/RoutingPane";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse } from "@shared/settings";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { routingPage } from "../helpers/routing-page.js";

// Settings › Routing › Quick judgements (v3):
//   - Decision model: compound picker (Off / decision models only)
//   - Judgement LLM: 3-mode compound picker (Follow Fast tasks (Low) / Custom chain / Off),
//     non-ACP chat models only, with Edit stepper for custom fallbacks.

const sel = (model: string, reasoningEffort = "provider-default") => ({ model, reasoningEffort });
const FLASH = "provider-1/deepseek/deepseek-flash";
const LUNA = "provider-1/openai/gpt-6-luna";
const JUDGE = "provider-1/vendor/judge-1";
const ACP_MODEL = "codex-cli/gpt-5.4";
const ROUTES = [
  "manager",
  "worker",
  "personal",
  "voiceAssistant",
  "fast",
  "page",
  "dream",
  "extraction"
];

function config(over: {
  decision?: ReturnType<typeof sel>;
  llm?: ReturnType<typeof sel>[];
  followFast?: boolean;
  fast?: ReturnType<typeof sel>[];
  toolReviewEnabled?: boolean;
  includeDecisionProvider?: boolean;
} = {}): SettingsConfigResponse {
  const [firstLlm, ...restLlm] = over.llm ?? [sel(LUNA, "low")];
  const [firstFast, ...restFast] = over.fast ?? [];
  const models = [
    { id: "deepseek/deepseek-flash", input: ["text"] },
    { id: "openai/gpt-6-luna", input: ["text"] },
    ...(over.includeDecisionProvider === false ? [] : [{ id: "vendor/judge-1", input: ["text"], kind: "decision" }])
  ];
  return {
    ok: true,
    restartRequired: false,
    models: {
      default: { model: FLASH, reasoningEffort: "high", modelFallbacks: [] },
      providers: {
        "provider-1": { type: "custom", baseURL: "", apiKeyConfigured: true, models },
        "codex-cli": { type: "acp", baseURL: "", apiKeyConfigured: true, models: [{ id: "gpt-5.4", input: ["text"] }] }
      }
    },
    agent: {
      modelOverrides: {
        ...Object.fromEntries(ROUTES.map((route) => [route, false])),
        fast: Boolean(firstFast)
      },
      ...Object.fromEntries(ROUTES.flatMap((route) => [[`${route}Model`, sel(FLASH, "high")], [`${route}ModelFallbacks`, []]])),
      ...(firstFast ? { fastModel: firstFast, fastModelFallbacks: restFast } : {}),
      decisionModel: over.decision ?? sel(JUDGE),
      judgementLlmModel: firstLlm ?? sel(""),
      judgementLlmModelFallbacks: restLlm,
      judgementLlmFollowFast: Boolean(over.followFast),
      toolReviewEnabled: Boolean(over.toolReviewEnabled),
      toolReviewRules: ""
    }
  } as unknown as SettingsConfigResponse;
}

function applied(cfg: SettingsConfigResponse, patch: { agent?: Record<string, unknown> }): SettingsConfigResponse {
  const next = structuredClone(cfg) as unknown as { agent: Record<string, unknown> };
  const agent = patch.agent ?? {};
  if ("decisionModel" in agent) {
    next.agent.decisionModel = agent.decisionModel ?? sel("");
  }
  if ("judgementLlmFollowFast" in agent) {
    next.agent.judgementLlmFollowFast = Boolean(agent.judgementLlmFollowFast);
  }
  if ("judgementLlmModel" in agent) {
    next.agent.judgementLlmModel = agent.judgementLlmModel ?? sel("");
  }
  if ("judgementLlmModelFallbacks" in agent) {
    next.agent.judgementLlmModelFallbacks = agent.judgementLlmModelFallbacks ?? [];
  }
  if ("toolReviewEnabled" in agent) {
    next.agent.toolReviewEnabled = Boolean(agent.toolReviewEnabled);
  }
  // Mirror SettingsService: turning Judgement LLM off disables toolReviewEnabled.
  const hasExplicit = Boolean((next.agent.judgementLlmModel as { model?: string })?.model);
  if (!hasExplicit && !next.agent.judgementLlmFollowFast) {
    next.agent.toolReviewEnabled = false;
  }
  return next as unknown as SettingsConfigResponse;
}

let host: HTMLElement;
let posts: Array<Record<string, unknown>> = [];

async function render(cfg = config()): Promise<void> {
  posts = [];
  let current = cfg;
  mockFetch((call: FetchCall) => {
    if (call.url === api.settingsConfig && (call.init?.method ?? "GET") !== "GET") {
      const patch = JSON.parse(String(call.init!.body)) as Record<string, unknown>;
      posts.push(patch);
      current = applied(current, patch);
      return jsonResponse(current);
    }
    return jsonResponse(current);
  });
  host = (await mountAsync(
    <MemoryRouter>
      <SettingsConfigProvider>
        <RoutingPane />
      </SettingsConfigProvider>
    </MemoryRouter>
  )).host;
  await settle();
}

const { lane, titlesOf, pickerOptions, button, openGroup, openLane, openTrigger, summary, judgementMode, judgementModeButton, toast } = routingPage(() => host);
const click = async (el: HTMLElement) => {
  act(() => el.click());
  await settle();
};

test("Decision model only offers decision models, can be turned Off, and re-picked", async () => {
  await render();
  await openGroup("judgements");
  expect(summary("decision")).toContain("vendor/judge-1");

  // Clear Decision model via inline × button -> turns Off.
  await click(lane("decision").querySelector<HTMLButtonElement>('[aria-label="Turn off Decision model"]')!);
  expect(posts.at(-1)).toEqual({ agent: { decisionModel: null } });
  expect(summary("decision")).toBe("Off");

  // Open compound picker: only Off + decision models are offered (no chat or ACP models).
  await openTrigger("decision");
  const modelRefs = pickerOptions()
    .map((el) => el.getAttribute("data-ref"))
    .filter((ref): ref is string => ref !== null);
  expect(modelRefs).toEqual([JUDGE]);
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === JUDGE)!);
  expect(posts.at(-1)).toEqual({ agent: { decisionModel: sel(JUDGE) } });
  expect(summary("decision")).toContain("vendor/judge-1");
});

test("Judgement LLM supports Off, Follow Fast tasks (Low), and Custom with fallbacks — without duplicating the primary model in the header", async () => {
  await render(config({ llm: [] }));
  await openGroup("judgements");
  expect(judgementMode()).toBe("off");
  expect(lane("judgementLlm").querySelector('[data-slot="compound-trigger"]') === null).toBe(true);

  // Switch to Follow Fast tasks (Low) via the header mode control.
  await click(judgementModeButton("follow-fast"));
  expect(posts.at(-1)).toEqual({
    agent: {
      judgementLlmFollowFast: true,
      judgementLlmModel: null,
      judgementLlmModelFallbacks: null
    }
  });
  expect(judgementMode()).toBe("follow-fast");
  const followsBox = lane("judgementLlm").querySelector('[data-slot="route-follows"]');
  expect(followsBox?.textContent).toContain("Follows Fast tasks (Low):");
  expect(followsBox?.textContent).toContain("deepseek/deepseek-flash");

  // Click Custom -> opens direct API model picker (excludes ACP and decision models).
  await click(judgementModeButton("custom"));
  const modelRefs = pickerOptions()
    .map((el) => el.getAttribute("data-ref"))
    .filter((ref): ref is string => ref !== null);
  expect(modelRefs).toEqual([FLASH, LUNA]);
  expect(modelRefs).not.toContain(JUDGE);
  expect(modelRefs).not.toContain(ACP_MODEL);

  // Pick FLASH -> expands RouteChain directly below without any duplicate header dropdown.
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === FLASH)!);
  expect(posts.at(-1)).toEqual({
    agent: {
      judgementLlmFollowFast: false,
      judgementLlmModel: sel(FLASH),
      judgementLlmModelFallbacks: []
    }
  });
  expect(judgementMode()).toBe("custom");
  expect(lane("judgementLlm").querySelector('[data-slot="compound-trigger"]') === null).toBe(true);

  await openLane("judgementLlm");
  await click(lane("judgementLlm").querySelector<HTMLButtonElement>("[data-add-step]")!);
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === LUNA)!);
  expect(posts.at(-1)).toEqual({
    agent: {
      judgementLlmFollowFast: false,
      judgementLlmModel: sel(FLASH),
      judgementLlmModelFallbacks: [sel(LUNA)]
    }
  });
  expect(titlesOf("judgementLlm")).toEqual([FLASH, LUNA]);

  // Turn Off via the header mode control.
  await click(judgementModeButton("off"));
  expect(posts.at(-1)).toEqual({
    agent: {
      judgementLlmFollowFast: false,
      judgementLlmModel: null,
      judgementLlmModelFallbacks: null
    }
  });
  expect(judgementMode()).toBe("off");
  expect(titlesOf("judgementLlm")).toEqual([]);
});

test("Judgement LLM in Follow Fast tasks mode lets Customize chain clone the resolved Fast tasks chain", async () => {
  await render(config({ llm: [], followFast: true, fast: [sel(FLASH, "high")] }));
  await openGroup("judgements");
  expect(judgementMode()).toBe("follow-fast");
  await click(button(lane("judgementLlm").querySelector('[data-slot="route-follows"]'), "Customize chain")!);
  expect(posts.at(-1)).toEqual({
    agent: {
      judgementLlmFollowFast: false,
      judgementLlmModel: sel(FLASH, "low"),
      judgementLlmModelFallbacks: []
    }
  });
  expect(judgementMode()).toBe("custom");
  expect(titlesOf("judgementLlm")).toEqual([FLASH]);
});

test("Judgement LLM in Follow Fast tasks mode warns when Fast tasks has only ACP models", async () => {
  await render(config({ llm: [], followFast: true, fast: [sel(ACP_MODEL, "high")] }));
  await openGroup("judgements");
  expect(lane("judgementLlm").querySelector('[data-slot="route-warning"]')?.textContent).toContain("Needs API model");
  expect(lane("judgementLlm").querySelector('[data-slot="route-follows"]')?.textContent).toContain("No direct API model in Fast tasks");
});

test("Undoing turning off Judgement LLM also restores toolReviewEnabled when the change disabled it", async () => {
  await render(config({ llm: [sel(LUNA, "low")], toolReviewEnabled: true }));
  await openGroup("judgements");
  await click(judgementModeButton("off"));
  expect(posts.at(-1)).toEqual({
    agent: {
      judgementLlmFollowFast: false,
      judgementLlmModel: null,
      judgementLlmModelFallbacks: null
    }
  });
  expect(toast()?.textContent).toContain("Judgement LLM turned off");

  await click(button(toast(), "Undo")!);
  expect(posts.at(-1)).toEqual({
    agent: {
      judgementLlmFollowFast: false,
      judgementLlmModel: sel(LUNA, "low"),
      judgementLlmModelFallbacks: [],
      toolReviewEnabled: true
    }
  });
});

test("changing Fast tasks invalidates a Follow-Fast Judgement LLM Undo toast so stale toolReviewEnabled is never sent", async () => {
  await render(config({ llm: [], followFast: true, fast: [sel(FLASH, "high")], toolReviewEnabled: true }));
  await openGroup("judgements");
  await click(judgementModeButton("off"));
  expect(toast()?.textContent).toContain("Judgement LLM turned off");

  // Changing Fast tasks to an ACP-only model invalidates the Follow-Fast Undo toast.
  await openTrigger("fast");
  await click(pickerOptions().find((el) => el.getAttribute("data-ref") === ACP_MODEL)!);
  expect(toast() === null).toBe(true);
});

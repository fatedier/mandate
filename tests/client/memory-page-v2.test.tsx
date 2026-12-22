import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { MemoryBriefDto, MemoryDreamRunDto, MemoryEntryDto, MemoryEntryHistoryResponse, MemoryStatsResponse } from "@shared/api-contracts";
import { BriefsSection } from "@/routes/memory/BriefsSection";
import { DreamRunDialog } from "@/routes/memory/dream/DreamRunDialog";
import { MemoryDetailDialog } from "@/routes/memory/MemoryEntryDetail";
import { RoutingPane } from "@/routes/settings/RoutingPane";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse } from "@shared/settings";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
/** The Memory page. */

const STATS: MemoryStatsResponse = {
  totals: { available: 12, archived: 3, total: 15 },
  byScope: { user: 5, project: 7 },
  byType: { preference: 4, knowledge: 7 },
  byProject: [{ projectId: "proj_project-1", name: "project-1", count: 7 }],
  projectNames: { "proj_project-1": "project-1" }
};

function brief(over: Partial<MemoryBriefDto> = {}): MemoryBriefDto {
  return {
    scope: "user", projectId: null, projectName: null,
    content: "Writes the billing service.\n### Working rules\n- Ask before a **migration**.",
    builtAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), stale: false, bytes: 4120, byteLimit: 6000,
    ...over
  };
}

async function briefs(list: MemoryBriefDto[]) {
  const { host } = await mountAsync(
    <MemoryRouter>
      <BriefsSection briefs={list} stats={STATS} />
    </MemoryRouter>
  );
  return host;
}

test("a brief whose memories changed says the next dream will rewrite it; with none, the section says when they come", async () => {
  const stale = await briefs([brief({ stale: true })]);
  expect(stale.textContent).toContain("changes waiting for the next dream");
  expect(stale.querySelector('[data-slot="brief-stale"]') !== null).toBe(true);
  // Expanding reveals human-readable KB capacity with exact byte tooltip.
  act(() => { stale.querySelector<HTMLButtonElement>('[data-slot="brief"] button')!.click(); });
  await settle(5);
  const cap = stale.querySelector<HTMLElement>('[data-slot="brief-capacity"]')!;
  expect(cap.textContent).toContain("4.0 KB / 5.9 KB (69%)");
  expect(cap.title).toBe("4,120 of 6,000 bytes");
  const empty = await briefs([]);
  expect(empty.textContent).toContain("No briefs yet.");
});

const ENTRY: MemoryEntryDto = {
  id: "mem_abcdefghijkl", scope: "project", projectId: "proj_project-1", workerId: null, type: "preference",
  source: "user", userQuote: "deploy on Tuesday, then post the notes", status: "available",
  content: "project-1 deploys on Tuesdays, then posts the notes.",
  createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-06T00:00:00.000Z", metadata: null
};

const HISTORY: MemoryEntryHistoryResponse = {
  events: [
    { at: "2026-10-06T00:00:00.000Z", text: "The dream merged mem_12345678 into this", detail: "same rule" },
    { at: "2026-10-01T00:00:00.000Z", text: "Remembered from your words" }
  ],
  sourceThread: { id: "thr_w", scope: "worker", title: null, projectSlug: "md-project-1", workerSlug: "release", workerName: "release", archived: false }
};

// The version a change of the text replaced is kept, one back: the detail
// shows it.
test("a memory's detail shows the version before its last update", async () => {
  mockFetch(() => jsonResponse(HISTORY));
  const previous = { content: "project-1 deploys on Tuesdays.", updatedAt: "2026-10-01T00:00:00.000Z" };
  const { host } = await mountAsync(
    <MemoryRouter>
      <MemoryDetailDialog entry={{ ...ENTRY, metadata: { previous: { ...previous, replacedAt: "2026-10-06T00:00:00.000Z" } } }} open onOpenChange={() => {}} />
    </MemoryRouter>
  );
  await settle(10);
  const before = document.body.querySelector('[data-slot="memory-before-update"]');
  expect(before?.textContent).toBe("project-1 deploys on Tuesdays.");
  expect(document.body.textContent).toContain("before the last update");
  void host;
});

function runDto(id: string, projectName: string): MemoryDreamRunDto {
  return {
    id, trigger: "manual", status: "succeeded", provider: "openai", model: "m", phase: "project",
    projectId: `p_${projectName}`, projectName, appliedCount: 0, actionCount: 0,
    actionCounts: { update: 0, merge: 0, archive: 0, move: 0, split: 0 },
    rejectedCount: 0, finishReason: null, error: null, metadata: null,
    startedAt: "2026-10-07T00:00:00.000Z", finishedAt: "2026-10-07T00:01:00.000Z",
    availableCountBefore: 0, availableCountAfter: 0
  };
}

test("a merge points to the memory that remains; one that named itself shows no arrow", async () => {
  const run = runDto("drm_arrow", "project-1");
  const base = { runId: run.id, status: "applied", confidence: null, error: null, source: null, createdAt: run.startedAt, appliedAt: run.startedAt };
  const actions = [
    { ...base, id: "dma_s", actionType: "merge", memoryId: "mem_selfselfs", targetMemoryId: "mem_selfselfs", reason: "same", before: { content: "one" }, after: { content: "one" } },
    { ...base, id: "dma_m", actionType: "merge", memoryId: "mem_mergedaway", targetMemoryId: "mem_keptkeptk", reason: "same", before: { content: "dup" }, after: { content: "dup", status: "archived" } }
  ];
  await mountAsync(
    <MemoryRouter>
      <DreamRunDialog open onOpenChange={() => {}} run={run} actions={actions as unknown as Parameters<typeof DreamRunDialog>[0]["actions"]} />
    </MemoryRouter>
  );
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("merged into mem_kept");
  expect([...dialog.querySelectorAll('span[title="mem_keptkeptk"]')].length).toBe(1);
  // Its own id once, with no arrow to itself.
  expect([...dialog.querySelectorAll('span[title="mem_selfselfs"]')].length).toBe(1);
});

test("Settings › Routing › Embeddings shows body-face placeholder when unset and saves picked embedding models", async () => {
  const posts: unknown[] = [];
  let currentModel = "";
  const cfg = () => ({
    ok: true,
    restartRequired: false,
    memory: { embedding: { model: currentModel }, dream: { enabled: true } },
    models: {
      default: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default", modelFallbacks: [] },
      providers: {
        "team-proxy": {
          type: "custom",
          models: [
            { id: "gpt-5", input: ["text"] },
            { id: "text-embedding-3-small", input: ["text"], kind: "embedding" }
          ]
        }
      }
    },
    agent: {
      modelOverrides: {},
      managerModel: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default" },
      managerModelFallbacks: [],
      workerModel: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default" },
      workerModelFallbacks: [],
      personalModel: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default" },
      personalModelFallbacks: [],
      voiceAssistantModel: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default" },
      voiceAssistantModelFallbacks: [],
      dreamModel: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default" },
      dreamModelFallbacks: [],
      fastModel: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default" },
      fastModelFallbacks: [],
      extractionModel: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default" },
      extractionModelFallbacks: [],
      pageModel: { model: "team-proxy/gpt-5", reasoningEffort: "provider-default" },
      pageModelFallbacks: [],
      decisionModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModelFallbacks: [],
      judgementLlmFollowFast: false,
      toolReviewEnabled: false
    }
  } as unknown as SettingsConfigResponse);
  mockFetch((call) => {
    if (call.init?.method === "POST") {
      const sent = JSON.parse(String(call.init.body)) as { memory?: { embedding?: { model?: string } } };
      posts.push(sent);
      currentModel = sent.memory?.embedding?.model ?? "";
    }
    return jsonResponse(cfg());
  });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/settings?tab=routing&route=embeddings"]}>
      <SettingsConfigProvider>
        <RoutingPane />
      </SettingsConfigProvider>
    </MemoryRouter>
  );
  await settle(10);
  const trigger = host.querySelector<HTMLButtonElement>('[data-slot="compound-trigger"][aria-label="Embedding model"]')!;
  // Without one, recall matches words only (the server searches its full-text
  // index alone), rendered in the body face rather than mono.
  expect(trigger.textContent).toBe("None — recall by words only");
  const summary = trigger.querySelector('[data-slot="section-summary"]')!;
  expect(summary.className.split(/\s+/)).not.toContain("font-mono");

  // Picking an embedding model saves `{ memory: { embedding: { model } } }` immediately.
  act(() => { trigger.click(); });
  await settle(10);
  const option = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-slot="route-model-picker"] [role="option"]'))
    .find((btn) => btn.textContent?.includes("text-embedding-3-small"))!;
  act(() => { option.click(); });
  await settle(10);
  expect(posts).toContainEqual({ memory: { embedding: { model: "team-proxy/text-embedding-3-small" } } });
});

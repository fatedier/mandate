import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { mount, settleUntil } from "../helpers/mount.js";
import { runCleanups } from "../helpers/cleanup.js";
import { clientWorker, clientProject } from "../helpers/client-builders.js";
import { HandoffCard } from "@/routes/personal/HandoffCard";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useProjectsStore } from "@/store/projects";
import type { PersonalHandoffDto } from "@shared/api/personal-agent";
import { AssistantMessage } from "@/routes/window/chat/AssistantMessage";
import type { AgentMessage } from "@/store/agent-chat";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useThreadTabsStore } from "@/store/thread-tabs";
import { mockFetch } from "../helpers/fetch.js";
afterEach(() => {
  runCleanups();
  usePersonalAgentStore.setState({ agent: null, handoffs: new Map() });
  act(() => useProjectsStore.getState().setProjectsState([]));
  useThreadTabsStore.setState({ tabs: null, latest: 0, applied: 0 });
  useAgentPageUi.setState({ open: true, narrowView: "chat", active: "page" });
});

const worker = clientWorker("wkr_1", {
  name: "release", tmuxWindowName: "release-win", createdAt: "2026-10-05T10:00:00.000Z", updatedAt: "2026-10-05T10:00:00.000Z", ownerThreadId: "thr_m"
});
const project = clientProject("p1", {
  name: "mandate", workingDir: "/m", tmuxSessionName: "md-project-1", createdAt: "2026-10-05T10:00:00.000Z", updatedAt: "2026-10-05T10:00:00.000Z", workers: [worker]
});

const handoff = (over: Partial<PersonalHandoffDto>): PersonalHandoffDto => ({
  id: "hof_1", kind: "worker", state: "delivered", text: "Keep the old install script", spoken: false,
  workerId: "wkr_1", workerName: "release", ownerThreadTitle: "Docs overhaul",
  threadId: "thr_w", threadTitle: null, newThreadTitle: null, reply: null, reason: null, stop: null,
  createdAt: "2026-10-05T10:00:00.000Z", updatedAt: "2026-10-05T10:00:00.000Z", repliedAt: null, ...over
});

const card = (host: HTMLElement) => host.querySelector('[data-slot="handoff-card"]')!;
const box = () => document.querySelector<HTMLElement>('[data-slot="handoff-peek"]');
const inBox = (slot: string) => box()?.querySelector<HTMLElement>(`[data-slot="${slot}"]`) ?? null;
const openBox = (host: HTMLElement) => act(() => { card(host).querySelector<HTMLButtonElement>('button[data-slot="handoff-target"]')!.click(); });

const toThread = { kind: "thread" as const, workerId: null, workerName: null, ownerThreadTitle: null, threadId: "thr_t", threadTitle: "PR reviews" };

test("a worker's box opens its chat in its thread's panel; one not among the projects, or a new thread not made yet, has the message alone", () => {
  const ways = (over: Partial<PersonalHandoffDto>) => {
    const { host, unmount } = mount(<HandoffCard handoffId="hof_1" fallback={handoff(over)} />, { path: "/agent" });
    openBox(host);
    const go = inBox("handoff-open");
    const seen = { body: inBox("handoff-peek-body")?.textContent ?? null, panel: inBox("handoff-panel") !== null, go: go ? [go.textContent, go.getAttribute("data-nav-to")] : null };
    unmount();
    return seen;
  };
  // A worker not among the projects (none are loaded here) has nowhere to open.
  expect(ways({ state: "delivered" })).toEqual({ body: "Keep the old install script", panel: false, go: null });
  act(() => useProjectsStore.getState().setProjectsState([project]));
  expect(ways({ state: "delivered" })).toEqual({ body: "Keep the old install script", panel: false, go: ["Open worker", "/threads/thr_m?worker=wkr_1&tab=chat"] });
  expect(ways({ ...toThread, state: "queued" })).toEqual({ body: "Keep the old install script", panel: true, go: ["Open thread", "/threads/thr_t"] });
  expect(ways({ ...toThread, threadId: null, threadTitle: null, newThreadTitle: "Billing", state: "failed" })).toEqual({ body: "Keep the old install script", panel: false, go: null });
});

// A thread's box opens it beside the personal agent too.
test("Open in panel opens the thread beside the personal agent and closes the box; opened again, it says Show in panel and only shows it", async () => {
  const posted: unknown[] = [];
  mockFetch(({ method, init }) => {
    if (method === "POST") posted.push(JSON.parse(String(init!.body)));
    return Response.json({ tabs: posted.length > 0 ? [{ threadId: "thr_t", createdAt: "2026-10-05T10:06:00.000Z" }] : [] });
  });
  const { host } = mount(<HandoffCard handoffId="hof_1" fallback={handoff({ ...toThread, state: "delivered" })} />, { path: "/agent" });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  openBox(host);
  await act(async () => { inBox("handoff-panel")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect([posted, useAgentPageUi.getState().active, box() === null]).toStrictEqual([[{ threadId: "thr_t" }], "thread:thr_t", true]);
  // Shown again from elsewhere, the button only shows it: nothing is sent.
  act(() => useAgentPageUi.setState({ active: "page" }));
  openBox(host);
  expect(inBox("handoff-panel")!.textContent).toBe("Show in panel");
  await act(async () => { inBox("handoff-panel")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect([posted.length, useAgentPageUi.getState().active]).toStrictEqual([1, "thread:thr_t"]);
});

test("a message_worker call reads as its card, not as a tool line; a refused one stays a line", async () => {
  const sent = handoff({});
  const message = {
    id: "m1", threadId: "thr_g", seq: 3, role: "assistant", source: "self", sourceThreadId: null, wakeId: "w1",
    wakeReason: null, wakeMetadata: null, wakeStartedAt: null, createdAt: "2026-10-05T10:00:00.000Z",
    content: { type: "assistant", text: "", toolCalls: [
      { toolCallId: "c1", toolName: "message_worker", args: { workerId: "wkr_1", text: "x" } },
      { toolCallId: "c2", toolName: "message_worker", args: { workerId: "wkr_9", text: "y" } }
    ] }
  } as unknown as AgentMessage;
  const results = new Map([
    ["c1", { result: { handoff: sent }, createdAt: "2026-10-05T10:00:01.000Z" }],
    ["c2", { result: { error: "worker is archived: old" }, createdAt: "2026-10-05T10:00:02.000Z" }]
  ]);
  const { host } = mount(<AssistantMessage message={message} toolResultsByCallId={results} activeToolCallId={null} />, { path: "/agent" });
  expect(host.querySelectorAll('[data-slot="handoff-card"]').length).toBe(1);
  expect(host.querySelectorAll('[data-slot="tool-run-line"]').length).toBe(1);
  // Opened, the run is the refused call alone (one call opens straight to its
  // details, two would list them): the sent one is its card.
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="tool-run-line"]')!.click(); });
  await settleUntil(() => host.querySelectorAll('[data-slot="tool-details"]').length === 1, "tool details mounted");
  expect(host.querySelectorAll('[data-slot="tool-details"]').length).toBe(1);
  expect(host.querySelectorAll('[data-slot="tool-call"]').length).toBe(0);
});

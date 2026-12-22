import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { ArchivedWorkerView } from "@/routes/threads/ArchivedWorkerView";
import type { ThreadWorkerRefDto } from "@shared/api/agents";
import { runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, type Mounted } from "../helpers/mount.js";
import { useArchivedThreadsStore } from "@/store/archived-threads";
import { useOlderLoadsStore } from "@/store/older-loads";

afterEach(() => {
  // Unmount first: a chat still mounted reads its emptied store as unread and
  // reads it again, into the next test.
  runCleanups();
  useArchivedThreadsStore.setState({ byId: new Map() });
  useOlderLoadsStore.setState({ byThread: new Map() });
});

const at = "2026-09-27T00:00:00.000Z";

const ref = (id: string): ThreadWorkerRefDto => ({
  workerId: id, name: id, projectId: "p1", projectName: "project-1", workerThreadId: `thr-${id}`, archivedAt: at
});
const msg = (thread: string, seq: number) => ({
  id: `${thread}-${seq}`, threadId: thread, seq, role: "assistant", source: "self", sourceThreadId: null,
  wakeId: null, content: { type: "assistant", text: `${thread} said ${seq}` }, createdAt: at
});

const archived = (worker: ThreadWorkerRefDto) => <MemoryRouter><ArchivedWorkerView worker={worker} /></MemoryRouter>;

async function show(worker: ThreadWorkerRefDto): Promise<Mounted> {
  const view = await mountAsync(archived(worker));
  await settle();
  return view;
}

async function openTab(host: HTMLElement, label: string) {
  const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === label)!;
  await act(async () => { tab.click(); await new Promise((r) => setTimeout(r, 0)); });
}
const openChat = (host: HTMLElement) => openTab(host, "Chat");

test("an archived worker's older messages load as its chat is scrolled to the top", async () => {
  const calls = mockFetch(({ url }) => {
    if (url.includes("/canvases")) return Response.json({ canvases: [] });
    if (url.includes("/plan")) return Response.json({});
    return url.includes("before=")
      ? Response.json({ thread: { id: "thr-a" }, messages: [msg("thr-a", 1)], hasMore: false })
      : Response.json({ thread: { id: "thr-a" }, messages: [msg("thr-a", 2)], hasMore: true });
  });
  const { host } = await show(ref("a"));
  await openChat(host);
  expect(host.querySelector('[data-fills-height="true"]')?.className.split(/\s+/)).toContain("flex-1");
  expect(host.textContent).toContain("thr-a said 2");
  // happy-dom lays nothing out: the scroller is given heights, then scrolled.
  const scroller = host.querySelector<HTMLElement>("[class*='overflow-y-auto']")!;
  Object.defineProperty(scroller, "scrollHeight", { get: () => 3000, configurable: true });
  Object.defineProperty(scroller, "clientHeight", { get: () => 500, configurable: true });
  await act(async () => {
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new window.Event("scroll"));
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(calls.some(({ url: u }) => u.includes("/api/agents/threads/thr-a") && u.includes("before=2"))).toBe(true);
  expect(host.textContent).toContain("thr-a said 1");
});

test("an archived worker's chat that fails to load says so and can retry", async () => {
  let attempts = 0;
  mockFetch(({ url }) => {
    if (url.includes("/canvases")) return Response.json({ canvases: [] });
    if (url.includes("/plan")) return Response.json({});
    if (url.includes("/api/agents/threads/thr-a")) {
      attempts++;
      if (attempts === 1) throw new TypeError("Failed to fetch");
    }
    return Response.json({ thread: { id: "thr-a" }, messages: [msg("thr-a", 2)], hasMore: false });
  });
  const { host } = await show(ref("a"));
  await openChat(host);
  const alert = host.querySelector('[data-slot="inline-error"]')!;
  expect(alert.textContent).toContain("Couldn't load the conversation.");
  expect(alert.textContent).toContain("Failed to fetch");
  await act(async () => { alert.querySelector("button")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settle();
  expect(host.querySelector('[data-slot="inline-error"]') === null).toBe(true);
  expect(host.textContent).toContain("thr-a said 2");
});

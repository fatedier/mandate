import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { WorkersOverview } from "@/routes/threads/WorkersOverview";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { useWakeActivityStore } from "@/store/wake-activity";
import type { ThreadWorker } from "@/hooks/useThreadWorkers";
import { runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mount, settle } from "../helpers/mount.js";
import { threadWorker } from "../helpers/client-builders.js";

test("a failed archived list says so, and reopening Archived tries again", async () => {
  let fail = true;
  mockFetch(() => (fail
    ? new Response("down", { status: 502 })
    : Response.json({ workers: [{ workerId: "old", name: "old-worker", projectId: "p1", projectName: "project-1", workerThreadId: null, archivedAt: "2026-09-27T00:00:00Z" }] })));
  const { host } = mount(<WorkersOverview threadId="thr_a" workers={[]} onOpen={() => {}} onOpenArchived={() => {}} onOpenCanvas={() => {}} />);
  const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  await act(async () => { toggle().click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(host.textContent).toContain("Could not load archived workers.");
  expect(host.textContent).not.toContain("None.");
  fail = false;
  await act(async () => { toggle().click(); await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { toggle().click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(host.textContent).toContain("old-worker");
  // An archived worker's name is a title too: the body font.
  const name = [...host.querySelectorAll("span")].find((s) => s.textContent === "old-worker")!;
  expect(name.className.split(/\s+/)).not.toContain("font-mono");
});

const overview = (workers: ThreadWorker[], onOpenCanvas: (id: string) => void = () => {}) =>
  mount(<WorkersOverview threadId="thr_a" workers={workers} onOpen={() => {}} onOpenArchived={() => {}} onOpenCanvas={onOpenCanvas} />).host;

afterEach(() => {
  runCleanups();
  setSystemTime();
  useWorkerPlansStore.setState({ plans: new Map() });
  useWakeActivityStore.setState({ activeByWorkerId: new Map() });
});

const listed = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: `cnv_Listed0000${i}`, title: i === 1 ? "Rollout plan" : `Report ${i}`, kind: i === 1 ? "design" : "report",
  scope: i === 1 ? "manager" : "worker", scopeId: i === 1 ? null : "w1", threadId: "thr_a",
  createdAt: "2026-10-28T08:00:00.000Z", updatedAt: `2026-10-28T0${9 - i}:00:00.000Z`,
  projectId: "p1", projectName: "project-1", projectSlug: "md-project-1",
  workerId: i === 1 ? null : "w1", workerName: i === 1 ? null : "release notes", workerSlug: i === 1 ? null : "notes"
}));

// An archived worker restored into another thread was never among this
// thread's active workers: the restore itself says the list may have changed.
test("the thread's reports are read again when a worker is restored or moved anywhere", async () => {
  let reads = 0;
  mockFetch(({ url }) => {
    if (!url.endsWith("/canvases")) return Response.json({ workers: [] });
    reads += 1;
    return Response.json({ canvases: reads === 1 ? listed(1) : [] });
  });
  const host = overview([threadWorker("f1")]);
  await settle();
  expect(host.querySelectorAll("[data-slot=thread-canvas]")).toHaveLength(1);
  await act(async () => { window.dispatchEvent(new CustomEvent("mandate:thread-workers-changed")); });
  await new Promise((r) => setTimeout(r, 150));
  await settle();
  expect(host.querySelector('section[aria-label="Reports and canvases"]') === null).toBe(true);
});

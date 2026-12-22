import { beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { ChangesSummaryLine } from "@/routes/window/ChangesSummaryLine";
import { resetChangesSummaryCache } from "@/routes/window/changes/useChangesSummary";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, type Mounted } from "../helpers/mount.js";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { useWorkItemsStore } from "@/store/work-items";
let view: Mounted | null = null;
let calls: string[] = [];

function stubChanges(body: unknown, status = 200) {
  mockFetch(({ url }) => {
    calls.push(url);
    return jsonResponse(body, status);
  });
}

beforeEach(() => {
  calls = [];
  resetChangesSummaryCache();
  useWorkerPlansStore.setState({ plans: new Map() });
  useWorkItemsStore.setState({ items: new Map() });
});

async function render(workerId: string, onOpenChanges: () => void = () => {}) {
  view = await mountAsync(
    <ChangesSummaryLine workerId={workerId} onOpenChanges={onOpenChanges} />,
    { path: "/projects/p/workers/f" }
  );
  await settle();
  return view.host;
}

const RESPONSE = {
  compare: "head", baseRef: "HEAD", mergeBase: "abc", head: "def",
  files: [{ path: "a.go" }, { path: "b.go" }, { path: "c.go" }, { path: "d.go" }, { path: "e.go" }, { path: "f.go" }],
  totalAdditions: 412, totalDeletions: 689
};

test("a failed request renders nothing and does not throw", async () => {
  stubChanges({ error: "not a git repo" }, 500);
  const el = await render("f4");
  expect(calls.length).toBe(1);
  expect(el.querySelector('[data-slot="changes-summary"]') === null).toBe(true);
});

test("clicking the changes summary invokes onOpenChanges directly", async () => {
  stubChanges(RESPONSE);
  let opened = 0;
  const el = await render("f5", () => { opened++; });
  const btn = el.querySelector<HTMLButtonElement>('[data-slot="changes-summary"]')!;
  act(() => { btn.click(); });
  expect(opened).toBe(1);
});

test("a reconnect refetches even when the mount was served from the cache", async () => {
  stubChanges(RESPONSE);
  await render("f6");
  view!.unmount();
  const el = await render("f6");
  expect(calls.length).toBe(1);
  expect(el.querySelector('[data-slot="changes-summary"]')?.textContent).toBe("+412 −689 · 6 files · uncommitted");
  await act(async () => {
    // CustomEvent, not Event: the harness maps CustomEvent to happy-dom's
    // class and happy-dom rejects bun's native Event. Matches the app, which
    // dispatches `new CustomEvent("mandate:sse-open")`.
    window.dispatchEvent(new CustomEvent("mandate:sse-open"));
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(calls.length).toBe(2);
  expect(el.querySelector('[data-slot="changes-summary"]')?.textContent).toBe("+412 −689 · 6 files · uncommitted");
});

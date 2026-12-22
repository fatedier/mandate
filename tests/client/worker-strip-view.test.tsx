import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { WorkerStrip } from "../../src/client/routes/window/chat/WorkerStrip.js";
import type { WorkerStripRow } from "../../src/client/routes/window/chat/worker-strip.js";
import { useAgentChatStore } from "../../src/client/store/agent-chat.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { resetBackgroundTasksStore } from "../helpers/subagent-client.js";

// The strip above a manager thread's composer, as the reader meets it: one
// worker at work is its own row, what it is on and for how long; two or more
// are one line, the first of them and how many more are at work and waiting,
// which opens in place to a row each. A row opens its worker.

beforeEach(() => { setSystemTime(new Date("2026-10-14T10:12:41.000Z")); });
afterEach(() => {
  runCleanups();
  setSystemTime();
  // A task's steps and the list portal into document.body.
  document.body.innerHTML = "";
  resetBackgroundTasksStore();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const rows: WorkerStripRow[] = [
  { workerId: "f1", name: "legacy-compat", kind: "running", step: "Run the full validation", since: "2026-10-14T10:00:00.000Z" },
  { workerId: "f2", name: "evict-order", kind: "running", step: null, since: null },
  { workerId: "f3", name: "docs-sweep", kind: "waiting", wait: { kind: "command", lead: "Monitoring", label: "gh run list", mono: true }, since: "2026-10-14T10:04:29.000Z" },
  { workerId: "f4", name: "flaky-ci", kind: "waiting", wait: { kind: "pane", lead: "Watching", label: "codex", mono: false }, since: "2026-10-14T10:05:00.000Z" },
  { workerId: "f5", name: "bench-cache", kind: "waiting", wait: { kind: "pane", lead: "Watching", label: "bench", mono: false }, since: "2026-10-14T10:06:00.000Z" }
];

const click = (el: HTMLElement) => act(async () => { el.click(); });

test("when the fold goes away with focus in it, focus goes to the row that stays; focus taken elsewhere is left there", async () => {
  const props = { compact: false, onOpen: () => {} };
  const two = rows.slice(0, 2);
  const one = rows.slice(0, 1);
  const lone = (host: ParentNode) => host.querySelector<HTMLElement>('[data-slot="worker-strip-row"]')!;

  // Opened, on the first row; the other worker ends.
  const opened = await mountAsync(<WorkerStrip rows={two} {...props} />);
  await settle();
  await click(opened.host.querySelector<HTMLElement>('[data-slot="worker-strip-more"]')!);
  act(() => { lone(opened.host).focus(); });
  opened.rerender(<WorkerStrip rows={one} {...props} />);
  await settle();
  expect(document.activeElement === lone(opened.host)).toBe(true);
  runCleanups();

  // Folded, on the count.
  const folded = await mountAsync(<WorkerStrip rows={two} {...props} />);
  await settle();
  act(() => { folded.host.querySelector<HTMLElement>('[data-slot="worker-strip-more"]')!.focus(); });
  folded.rerender(<WorkerStrip rows={one} {...props} />);
  await settle();
  expect(document.activeElement === lone(folded.host)).toBe(true);
  runCleanups();

  // Folded, on the row itself: the same row stays, focus on it.
  const kept = await mountAsync(<WorkerStrip rows={two} {...props} />);
  await settle();
  const row = lone(kept.host);
  act(() => { row.focus(); });
  kept.rerender(<WorkerStrip rows={one} {...props} />);
  await settle();
  expect(lone(kept.host) === row).toBe(true);
  expect(document.activeElement === row).toBe(true);
  runCleanups();

  // Focus the reader took elsewhere is not taken back.
  const away = await mountAsync(<WorkerStrip rows={two} {...props} />);
  await settle();
  act(() => { away.host.querySelector<HTMLElement>('[data-slot="worker-strip-more"]')!.focus(); });
  const outside = document.createElement("button");
  document.body.appendChild(outside);
  act(() => { outside.focus(); });
  away.rerender(<WorkerStrip rows={one} {...props} />);
  await settle();
  expect(document.activeElement === outside).toBe(true);
});

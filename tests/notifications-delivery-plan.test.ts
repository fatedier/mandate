import { expect, test } from "bun:test";
import type { PresenceReport } from "../src/shared/api/notifications.js";
import { planDelivery } from "../src/server/modules/notifications/delivery-plan.js";
import { listsMatter } from "../src/server/modules/notifications/waiting-match.js";
import type { WaitingEntryDto } from "../src/shared/api/thread-status.js";

// Where a notice goes depends on where the user is: nothing when they look at
// it, a toast in the window they are using, a system notification on the
// desktop when they are at it (the phone a few minutes later), everything
// when they are away.

const NOW = new Date("2026-11-02T10:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const owners = (workerId: string) => (workerId === "wkr_w" ? "thr_a" : null);

function client(overrides: Partial<PresenceReport> & { windowId: string }): PresenceReport & { seenAt: Date } {
  return {
    device: "desktop",
    shell: "browser",
    visible: true,
    focused: true,
    lastInputAt: ago(10_000),
    path: "/projects",
    canShowSystem: true,
    seenAt: NOW,
    ...overrides
  };
}

/** What "Waiting on you" lists: thread thr_a's question, and worker wkr_w's. */
const listed = (key: string) => key === "thread:thr_a" || key === "worker:wkr_w";
const plan = (matterKey: string, clients: Array<PresenceReport & { seenAt: Date }>, desktopAppOn = true) =>
  planDelivery({ matterKey, clients, now: NOW, desktopAppOn, owners, listed });

test("the personal agent page counts as looking only for its own matters, not manager threads", () => {
  const agentPage = [client({ windowId: "c1", path: "/agent" })];
  expect(plan("agent:failed", agentPage)).toEqual({ kind: "looking" });
  expect(plan("thread:thr_a", agentPage)).toEqual({ kind: "in-use", toast: ["c1"] });
  expect(plan("worker:wkr_w", agentPage)).toEqual({ kind: "in-use", toast: ["c1"] });
});

test("the list shows the personal agent's own question and hold, and threads and workers by their entries", () => {
  const entry = (fields: Partial<WaitingEntryDto> & Pick<WaitingEntryDto, "kind">): WaitingEntryDto => ({
    key: "k", waiting: "input", threadId: null, threadTitle: null, workerId: null, workerName: null, text: "", place: null, ...fields
  });
  const list = [entry({ kind: "agent" }), entry({ kind: "question", threadId: "thr_a" }), entry({ kind: "worker", threadId: "thr_b", workerId: "wkr_w" })];
  expect(["agent:question", "agent:held", "thread:thr_a", "thread:thr_b", "worker:wkr_w", "worker:wkr_x", "agent:failed"].map((key) => listsMatter(list, key)))
    .toEqual([true, false, true, true, true, false, false]);
  expect(listsMatter([entry({ kind: "agent", threadId: "thr_global" })], "agent:held")).toBe(true);
});

test("no recent input anywhere is away, every client that can show it", () => {
  const clients = [
    client({ windowId: "tab", visible: false, focused: false, lastInputAt: ago(20 * 60_000) }),
    client({ windowId: "blocked", visible: false, focused: false, lastInputAt: null, canShowSystem: false }),
    client({ windowId: "app", shell: "desktop-app", visible: false, focused: false, lastInputAt: null })
  ];
  expect(plan("thread:thr_a", clients)).toEqual({ kind: "away", system: ["tab", "app"] });
  expect(plan("thread:thr_a", [])).toEqual({ kind: "away", system: [] });
});

import { beforeEach, expect, test } from "bun:test";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { emptyPlan } from "@shared/api/plans";
beforeEach(() => useWorkerPlansStore.setState({ plans: new Map() }));

test("the plan list a connection opens with fills the store, and never replaces a newer plan", async () => {
  const { attachSnapshotSseListeners } = await import("@/lib/snapshot-sse-listeners");
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  const newer = { ...emptyPlan("wkr_1"), conclusion: "pushed while reconnecting", updatedAt: "2026-09-14T10:05:00.000Z" };
  useWorkerPlansStore.getState().upsert(newer);
  const listed = [
    { ...emptyPlan("wkr_1"), conclusion: "listed, older", updatedAt: "2026-09-14T10:00:00.000Z" },
    { ...emptyPlan("wkr_2"), conclusion: "x", updatedAt: "2026-09-14T10:00:00.000Z" }
  ];
  source.dispatchEvent(new MessageEvent("workerPlans", { data: JSON.stringify({ plans: listed }) }));
  expect(useWorkerPlansStore.getState().plans.get("wkr_1")!.conclusion).toBe("pushed while reconnecting");
  expect(useWorkerPlansStore.getState().plans.get("wkr_2")!.conclusion).toBe("x");
});

test("a plan pushed over SSE lands in the store", async () => {
  const { attachSnapshotSseListeners } = await import("@/lib/snapshot-sse-listeners");
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  const plan = { ...emptyPlan("wkr_3"), conclusion: "pushed", updatedAt: "2026-09-14T10:00:00.000Z" };
  source.dispatchEvent(new MessageEvent("workerPlanUpdated", { data: JSON.stringify({ plan }) }));
  expect(useWorkerPlansStore.getState().plans.get("wkr_3")!.conclusion).toBe("pushed");
});

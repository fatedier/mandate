import { beforeEach, describe, expect, test } from "bun:test";
import { useWakeActivityStore } from "@/store/wake-activity";
import type { ActiveWakeDto } from "@shared/api-contracts";
import { mockFetch } from "../helpers/fetch.js";

function activeWorkers(): string[] {
  return [...useWakeActivityStore.getState().activeByWorkerId.keys()].sort();
}

function wakeOf(workerId: string): string | undefined {
  return useWakeActivityStore.getState().activeByWorkerId.get(workerId)?.wakeId;
}

const STARTED = "2026-09-29T10:00:00.000Z";

function snapshotEntry(overrides: Partial<ActiveWakeDto> = {}): ActiveWakeDto {
  return {
    threadId: "th-1",
    wakeId: "wake-1",
    scope: "worker",
    scopeId: "wkr-1",
    startedAt: "2026-09-29T10:00:00.000Z",
    ...overrides
  };
}

/** Workers already known to be at work, as the store holds them. */
function seed(...wakes: ActiveWakeDto[]): void {
  useWakeActivityStore.setState({ activeByWorkerId: new Map(wakes.map((w) => [w.scopeId!, { wakeId: w.wakeId, startedAt: w.startedAt }])) });
}

function deferResponses() {
  const requests: Array<{
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
  }> = [];
  mockFetch(() => new Promise<Response>((resolve, reject) => {
    requests.push({ resolve, reject });
  }));
  return requests;
}

describe("wake-activity store", () => {
  beforeEach(() => {
    useWakeActivityStore.setState({ activeByWorkerId: new Map() });
  });

  test("a refresh REPLACES the map — stale entries vanish", async () => {
    const store = useWakeActivityStore.getState();
    // Simulate a missed wakeFinished: wkr-stale is active in the client map
    // but absent from the authoritative snapshot.
    store.wakeStarted({ threadId: "th-s", wakeId: "wake-stale", scope: "worker", scopeId: "wkr-stale", startedAt: STARTED });
    mockFetch(() => Response.json({ wakes: [snapshotEntry({ threadId: "th-2", wakeId: "wake-2", scopeId: "wkr-2" })] }));
    await store.refetch();
    expect(activeWorkers()).toEqual(["wkr-2"]);
    expect(wakeOf("wkr-2")).toBe("wake-2");
  });

  for (const known of [true, false]) {
    test(`a finish received in flight prevents resurrection of a ${known ? "known" : "previously unknown"} wake`, async () => {
      const store = useWakeActivityStore.getState();
      const requests = deferResponses();
      if (known) seed(snapshotEntry());
      const refresh = store.refetch();
      store.wakeFinished(snapshotEntry());
      requests[0]!.resolve(Response.json({ wakes: [snapshotEntry()] }));
      await refresh;

      expect(activeWorkers()).toEqual([]);
    });
  }

  for (const includesFinished of [true, false]) {
    test(`a completed new-thread wake preserves an older running wake when the snapshot ${includesFinished ? "includes" : "omits"} the completed wake`, async () => {
      const store = useWakeActivityStore.getState();
      const requests = deferResponses();
      const older = snapshotEntry();
      const completed = snapshotEntry({ threadId: "new-thread", wakeId: "new-wake" });
      seed(older);
      const refresh = store.refetch();
      store.wakeStarted(completed);
      store.wakeFinished(completed);
      requests[0]!.resolve(Response.json({ wakes: includesFinished ? [older, completed] : [older] }));
      await refresh;

      expect(wakeOf("wkr-1")).toBe(older.wakeId);
    });
  }

  for (const newestFirst of [true, false]) {
    test(`overlapping refreshes only apply the latest request when it finishes ${newestFirst ? "first" : "last"}`, async () => {
      const store = useWakeActivityStore.getState();
      const requests = deferResponses();
      const older = store.refetch();
      const newest = store.refetch();
      store.wakeStarted(snapshotEntry());
      const held = useWakeActivityStore.getState().activeByWorkerId;
      const replyToOlder = async () => {
        requests[0]!.resolve(Response.json({ wakes: [snapshotEntry({ scopeId: "stale-worker", wakeId: "stale-wake" })] }));
        await older;
      };
      if (!newestFirst) {
        await replyToOlder();
        expect(useWakeActivityStore.getState().activeByWorkerId).toBe(held);
      }
      requests[1]!.resolve(Response.json({ wakes: [snapshotEntry({ scopeId: "current-worker", wakeId: "current-wake" })] }));
      await newest;
      if (newestFirst) await replyToOlder();

      expect(activeWorkers()).toEqual(["current-worker", "wkr-1"]);
    });
  }

  for (const failure of ["http", "network", "json"] as const) {
    test(`a ${failure} failure preserves live state and does not leak events into a retry`, async () => {
      const store = useWakeActivityStore.getState();
      const requests = deferResponses();
      const refresh = store.refetch();
      store.wakeStarted(snapshotEntry());
      if (failure === "network") requests[0]!.reject(new Error("Disconnected"));
      else requests[0]!.resolve(failure === "http" ? new Response(null, { status: 503 }) : new Response("invalid JSON"));
      if (failure === "http") await refresh;
      else await expect(refresh).rejects.toThrow();
      expect(activeWorkers()).toEqual(["wkr-1"]);
      const retry = store.refetch();
      requests[1]!.resolve(Response.json({ wakes: [] }));
      await retry;

      expect(activeWorkers()).toEqual([]);
    });
  }
});

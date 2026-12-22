import { afterEach, expect, test } from "bun:test";
import { newThreadState, useAgentChatStore, type ThreadState } from "../../src/client/store/agent-chat.js";
import { mockFetch } from "../helpers/fetch.js";

afterEach(() => {
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const SCOPE = { type: "worker" as const, workerId: "active-wake-f" };
const STARTED = "2026-09-29T10:00:00.000Z";

function answerWith(body: Record<string, unknown>) {
  mockFetch(() => Response.json({ thread: { id: "t1" }, messages: [], hasMore: false, ...body }));
}

function seedThread(patch: Partial<ThreadState>) {
  useAgentChatStore.setState({ threadsByScope: new Map([["worker:active-wake-f", { ...newThreadState(), threadId: "t1", ...patch }]]) });
}

const phase = () => useAgentChatStore.getState().threadsByScope.get("worker:active-wake-f")!.wakePhase;

// A page read's activeWake against what the store already holds: `seed` is the
// thread's wake before the read (none: the read opens the thread).
const readRows: Array<{
  name: string;
  seed?: ThreadState["wakePhase"];
  activeWake: { wakeId: string; startedAt: string } | null;
  wakePhase: ThreadState["wakePhase"];
}> = [
  {
    name: "a thread opened mid-turn shows the wake it is running, and since when",
    activeWake: { wakeId: "w9", startedAt: STARTED },
    wakePhase: { wakeId: "w9", phase: "thinking", startedAt: STARTED }
  },
  {
    name: "a thread with nothing running stays idle",
    activeWake: null,
    wakePhase: { wakeId: null, phase: "idle" }
  },
  {
    // The finish arrived over SSE while the page was on its way.
    name: "a page read before a wake finished does not bring that wake back",
    seed: { wakeId: "w9", phase: "idle" },
    activeWake: { wakeId: "w9", startedAt: STARTED },
    wakePhase: { wakeId: "w9", phase: "idle" }
  },
  {
    name: "a page read before a newer wake started does not replace it",
    seed: { wakeId: "w10", phase: "thinking", startedAt: "2026-09-29T10:05:00.000Z" },
    activeWake: { wakeId: "w9", startedAt: STARTED },
    wakePhase: { wakeId: "w10", phase: "thinking", startedAt: "2026-09-29T10:05:00.000Z" }
  },
  {
    name: "a wake the send already knew of learns when it began",
    seed: { wakeId: "w9", phase: "thinking" },
    activeWake: { wakeId: "w9", startedAt: STARTED },
    wakePhase: { wakeId: "w9", phase: "thinking", startedAt: STARTED }
  }
];

test.each(readRows)("$name", async ({ seed, activeWake, wakePhase }) => {
  if (seed) seedThread({ wakePhase: seed });
  answerWith({ activeWake });
  await useAgentChatStore.getState().ensureThreadLoaded(SCOPE);
  expect(phase()).toEqual(wakePhase);
});

async function catchUpWith(body: Record<string, unknown>) {
  let read!: () => void;
  const done = new Promise<void>((resolve) => { read = resolve; });
  mockFetch(() => {
    queueMicrotask(read);
    return Response.json({ thread: { id: "t1" }, messages: [], ...body });
  });
  await useAgentChatStore.getState().ensureThreadLoaded(SCOPE);
  await done;
  await Bun.sleep(0);
}

// A compaction leaves the store by its finished or failed event. One missed
// (the page asleep on a phone for the minute it takes, the stream down) would
// leave the thread "compacting" for good: its working line, its greyed commands.
const compaction = () => useAgentChatStore.getState().threadsByScope.get("worker:active-wake-f")!.compressionPhase;

test("a read leaves a compaction alone when it still finds one, was taken before it began, or omits compacting", async () => {
  const phase = { compressionId: "c1", startedAt: STARTED };
  seedThread({ loaded: true, oldestSeqLoaded: 1, compressionPhase: phase });
  // Still compacting, by hand.
  await catchUpWith({ activeWake: null, compacting: true, readAt: "2026-09-29T10:01:00.000Z" });
  expect(compaction()).toEqual(phase);
  // Still compacting at a running wake's gate.
  await catchUpWith({ activeWake: { wakeId: "w9", startedAt: STARTED }, compacting: true, readAt: "2026-09-29T10:01:00.000Z" });
  expect(compaction()).toEqual(phase);
  // The read is older than the compaction.
  await catchUpWith({ activeWake: null, compacting: false, readAt: "2026-09-29T09:59:00.000Z" });
  expect(compaction()).toEqual(phase);
  // A server that does not say: nothing is concluded.
  await catchUpWith({ activeWake: null, readAt: "2026-09-29T10:01:00.000Z" });
  expect(compaction()).toEqual(phase);
});

test("a send whose wake starts after a stale compaction clears compressionPhase", async () => {
  seedThread({ loaded: true, oldestSeqLoaded: 1, compressionPhase: { compressionId: "c1", startedAt: STARTED } });
  const later = "2026-09-29T10:05:00.000Z";
  mockFetch(() => Response.json({ threadId: "t1", messageId: "m1", wakeId: "w10", wakeStartedAt: later }, { status: 202 }));
  await useAgentChatStore.getState().sendMessage(SCOPE, "hi");
  expect(compaction()).toBe(null);
  expect(phase()).toEqual({ wakeId: "w10", phase: "thinking", startedAt: later });
});

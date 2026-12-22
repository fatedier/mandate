import { afterEach, expect, test } from "bun:test";
import { toast } from "sonner";
import { startTerminalsPolling, useTerminalsStore } from "@/store/terminals";
import { onCleanup } from "../helpers/cleanup.js";

afterEach(() => { useTerminalsStore.setState({ sessions: null, pins: [], status: "idle", error: null, latest: 0, applied: 0, listApplied: 0 }); });

type Answer = { status: number; body: unknown };
/** fetch, answered by the test in the order it chooses. */
function deferredFetch() {
  const calls: Array<{ url: string; init?: RequestInit; answer: (a: Answer) => void }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => new Promise<Response>((resolve) => {
    calls.push({ url: String(url), init, answer: (a) => resolve(new Response(JSON.stringify(a.body), { status: a.status })) });
  })) as typeof fetch;
  onCleanup(() => { globalThis.fetch = original; });
  return calls;
}
function errorToasts() {
  const shown: Array<[string, string | undefined]> = [];
  const original = toast.error;
  toast.error = ((message: unknown, data?: { description?: string }) => { shown.push([String(message), data?.description]); return ""; }) as typeof toast.error;
  onCleanup(() => { toast.error = original; });
  return shown;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
test("polling reads every interval while the page is visible, and not while hidden", () => {
  let visible = true;
  let tickFn: (() => void) | null = null;
  let reads = 0;
  const stop = startTerminalsPolling({
    read: () => { reads += 1; },
    visible: () => visible,
    every: (fn) => { tickFn = fn; return () => { tickFn = null; }; }
  });
  expect(reads).toBe(1);
  tickFn!();
  expect(reads).toBe(2);
  visible = false;
  tickFn!();
  expect(reads).toBe(2);
  stop();
  expect(tickFn).toBeNull();
});

// Pins dragged into another order: shown at once, then saved; a failure says
// so and reads the pins again.
const PINNED = (paneId: string, pid: number) => ({ paneId, pid, pinnedAt: "2026-11-13T00:00:00.000Z" });

test("a reorder the server refuses says Couldn't move this terminal. and reads the pins again, so the order goes back", async () => {
  const calls = deferredFetch();
  const shown = errorToasts();
  useTerminalsStore.setState({ sessions: [], pins: [PINNED("%1", 101), PINNED("%2", 102)] });
  const moved = useTerminalsStore.getState().reorderPins([{ paneId: "%2", pid: 102 }, { paneId: "%1", pid: 101 }]);
  await tick();
  calls[0]!.answer({ status: 500, body: { error: "disk full" } });
  await moved;
  expect(shown).toEqual([["Couldn't move this terminal.", "disk full"]]);
  await tick();
  expect(calls[1]!.init?.method ?? "GET").toBe("GET");
  calls[1]!.answer({ status: 200, body: { sessions: [], pins: [PINNED("%1", 101), PINNED("%2", 102)] } });
  await tick();
  await tick();
  expect(useTerminalsStore.getState().pins.map((p) => p.paneId)).toEqual(["%1", "%2"]);
});

import { afterEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { useSubagentConversation } from "@/hooks/useSubagentThread";
import { RELEASE_AFTER_MS, useAgentChatStore } from "@/store/agent-chat";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { realClock } from "../helpers/fake-clock.js";

afterEach(() => {
  runCleanups();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

function LoggedSteps({ threadId, log }: { threadId: string; log: string[] }) {
  const { thread, olderError } = useSubagentConversation(threadId, { whole: true });
  const text = olderError ? `error: ${olderError}` : thread?.loaded ? "loaded" : "loading";
  log.push(text);
  return <div data-slot="steps">{text}</div>;
}

test("a failure from before it was let go is never shown when it is opened again, not even for a moment", async () => {
  const id = "thr_child_v3";
  const step = (seq: number) => ({
    id: `v3-${seq}`, threadId: id, seq, role: "assistant", source: "self", wakeId: "w", createdAt: "2026-10-19T09:00:00.000Z",
    content: { type: "assistant", text: "", toolCalls: [{ toolCallId: `c${seq}`, toolName: "read", args: { path: "/repo/a" } }] }
  });
  let fail = true;
  mockFetch((call) => call.url.includes("before=")
    ? (fail ? jsonResponse({ error: "gone" }, 500) : new Promise<Response>(() => {}))
    : call.url.includes("since=")
      ? jsonResponse({ thread: { id }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null })
      : jsonResponse({ thread: { id }, messages: [step(51)], hasMore: true, contextUsage: null, activeWake: null, readAt: null }));
  const before: string[] = [];
  const first = await mountAsync(<LoggedSteps threadId={id} log={before} />);
  await settle();
  expect(before.at(-1)).toContain("error:");
  fail = false;
  jest.useFakeTimers();
  act(() => { first.unmount(); jest.advanceTimersByTime(RELEASE_AFTER_MS); });
  realClock();
  const after: string[] = [];
  await mountAsync(<LoggedSteps threadId={id} log={after} />);
  await settle();
  expect(after.at(-1)).toBe("loaded");
  expect(after.filter((text) => text.startsWith("error:"))).toEqual([]);
});

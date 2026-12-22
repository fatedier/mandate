import { afterEach, describe, expect, jest, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { SENDING_INDICATOR_DELAY_MS, UserMessage } from "../../src/client/routes/window/chat/UserMessage.js";
import { useManagerThreadsStore } from "../../src/client/store/manager-threads.js";
import type { ArchivedThreadDto } from "../../src/shared/api/agents.js";
import type { Mention } from "../../src/shared/mentions.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mount, mountAsync } from "../helpers/mount.js";
import { fakeClock } from "../helpers/fake-clock.js";
// A send swaps the bubble through "sending" to "sent" and then to the stored
// message. Over a slow link that swap used to add a bordered "sending" row and
// then take it away, so the bubble jumped by a line.

type Status = "sending" | "sent" | "persisted";
function render(status: Status) {
  const message = (next: Status) => <UserMessage text="ok" status={next} />;
  const { host: container, rerender } = mount(message(status));
  const draw = (next: Status) => rerender(message(next));
  const bubble = () => container.querySelector('[data-slot="user-bubble"]') as HTMLElement;
  return {
    rerender: draw,
    spinner: () => container.querySelector('[aria-label="Sending"]'),
    bubble,
    // What sizes the bubble: its rows, and whether it has a border.
    shape: () => ({
      rows: Array.from(bubble().children).map((row) => row.tagName.toLowerCase()),
      bordered: bubble().className.split(/\s+/).includes("border"),
      slot: container.querySelector('[data-slot="sending-slot"]') !== null
    })
  };
}

/** The sending state waits out its delay by the clock: tests that wait fake it
 *  first (fakeClock) and move it on. */
const wait = (ms: number) => act(() => { jest.advanceTimersByTime(ms); });

test("the spinner goes when the send settles, and a bubble that goes back to sending waits the full delay again", async () => {
  fakeClock();
  const view = render("sending");
  await wait(SENDING_INDICATOR_DELAY_MS + 50);
  expect(view.spinner() === null).toBe(false);
  view.rerender("sent");
  expect(view.spinner() === null).toBe(true);
  view.rerender("sending");
  expect(view.spinner() === null).toBe(true);
  await wait(SENDING_INDICATOR_DELAY_MS + 50);
  expect(view.spinner() === null).toBe(false);
});

test("the transcript labels a relayed message by the agent's name, spoken or typed, and nothing else", async () => {
  const { ChatMessageList } = await import("@/routes/window/chat/ChatMessageList");
  const { newThreadState } = await import("@/store/agent-chat");
  const { usePersonalAgentStore } = await import("@/store/personal-agent");
  type Message = import("@/store/agent-chat").AgentMessage;
  usePersonalAgentStore.getState().setAgent({ threadId: "thr_g", name: "Jarvis", named: true, unread: false, voiceConfigured: true, lastVisibleSeq: 0, seenSeq: 0, questions: [] });
  const at = "2026-10-05T10:00:00.000Z";
  const user = (seq: number, text: string, relay?: { spoken: boolean }): Message => ({
    id: `m${seq}`, threadId: "thr_w", seq, role: "user", source: "user", sourceThreadId: null, wakeId: null, createdAt: at,
    content: { type: "text", text, ...(relay ? { relay: { by: "personal", spoken: relay.spoken, handoffId: `hof_${seq}` } } : {}) }
  } as unknown as Message);
  const thread = { ...newThreadState(), threadId: "thr_w", loaded: true, messages: [user(1, "typed by me"), user(2, "relayed typed", { spoken: false }), user(3, "relayed spoken", { spoken: true })], oldestSeqLoaded: 1 };
  try {
    const { host } = await mountAsync(<ChatMessageList thread={thread} onLoadOlder={async () => {}} onRetryFailed={() => {}} />);
    expect([...host.querySelectorAll('[data-slot="relay-label"]')].map((el) => el.textContent)).toEqual(["via Jarvis", "via Jarvis · Voice"]);
    expect(host.textContent).toContain("typed by me");
  } finally {
    usePersonalAgentStore.setState({ agent: null });
  }
});

// A message's mentions of other threads, drawn in its bubble.
describe("mentions", () => {
  afterEach(() => {
    runCleanups();
    act(() => useManagerThreadsStore.setState({ threads: new Map(), archived: [] }));
  });

  const M: Mention = { kind: "thread", id: "thr_errors", label: "Parser errors" };
  const TEXT = "跟进 @Parser errors，有结论告诉我";

  function bubble(text: string, mentions?: Mention[]) {
    const { host } = mount(<MemoryRouter><UserMessage text={text} status="persisted" {...(mentions ? { mentions } : {})} /></MemoryRouter>);
    // Read as strings: a failing match on DOM nodes would try to print them whole.
    return { host, links: () => [...host.querySelectorAll<HTMLAnchorElement>('[data-slot="bubble-text"] a')].map((a) => ({ href: a.getAttribute("href"), text: a.textContent })) };
  }

  test("a mention of an archived thread still opens it; of a deleted one is plain text", () => {
    const archived: ArchivedThreadDto = { id: "thr_errors", title: "Parser errors", archivedAt: "2026-10-19T01:00:00.000Z", lastActivityAt: "2026-10-19T01:00:00.000Z", workers: 0, canvases: 0, labels: [], projects: [] };
    act(() => useManagerThreadsStore.setState({ threads: new Map(), archived: [archived] }));
    expect(bubble(TEXT, [M]).links().map((a) => a.href)).toEqual(["/threads/thr_errors"]);
    act(() => useManagerThreadsStore.setState({ threads: new Map(), archived: [] }));
    const gone = bubble(TEXT, [M]);
    expect(gone.links()).toEqual([]);
    expect(gone.host.querySelector('[data-slot="bubble-text"]')!.textContent).toBe(TEXT);
  });

});

import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ThreadLabels } from "@/routes/threads/ThreadLabels";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useTaskBoardStore } from "@/store/task-board";
import { usePersonalAgentStore } from "@/store/personal-agent";
import type { ArchivedThreadDto, ThreadLabelDto } from "@shared/api/agents";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mount, settleUntil, typeInto } from "../helpers/mount.js";
import { managerThreadDto, taskDto } from "../helpers/client-builders.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";

// A thread's labels on the client: the store's add and remove (an open
// thread's or an archived one's), and the header's chips with the field that
// edits them in place, shared with a task's.

afterEach(() => {
  runCleanups();
  resetTaskBoardStore();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
    usePersonalAgentStore.setState({ agent: null });
  });
});

const ARCHIVED_AT = "2026-10-13T09:00:00.000Z";
const archivedEntry = (id: string, patch: Partial<ArchivedThreadDto> = {}): ArchivedThreadDto => ({
  id, title: id, archivedAt: ARCHIVED_AT, lastActivityAt: ARCHIVED_AT, workers: 0, canvases: 0, labels: [], projects: [], ...patch
});
const owner = (name: string): ThreadLabelDto => ({ name, by: "owner" });
const agent = (name: string): ThreadLabelDto => ({ name, by: "agent" });
const store = () => useManagerThreadsStore.getState();
const labelsOf = (id: string) => (store().threads.get(id) ?? store().archived.find((t) => t.id === id))?.labels.map((l) => `${l.name}:${l.by}`);

/** thr_a open and thr_old archived, and a server that answers each label change. */
function seed(answer: (call: FetchCall) => Response | undefined = () => undefined, labels: ThreadLabelDto[] = []) {
  const calls = mockFetch((call) => answer(call) ?? jsonResponse({ archived: [] }));
  act(() => {
    store().replaceAll([managerThreadDto("thr_a", { labels }), managerThreadDto("thr_b")]);
    useManagerThreadsStore.setState({ archived: [archivedEntry("thr_old", { title: "Old release" })], archivedLoaded: true });
  });
  return calls;
}
const labelCalls = (calls: FetchCall[]) => calls.filter((c) => c.url.includes("/labels")).map((c) => `${c.method} ${c.url} ${c.init?.body ?? ""}`.trim());

/** The header's labels as the thread page gives them: read from the store. */
function Header({ threadId }: { threadId: string }) {
  const labels = useManagerThreadsStore((s) => (s.threads.get(threadId) ?? s.archived.find((t) => t.id === threadId))?.labels ?? []);
  return <ThreadLabels threadId={threadId} labels={labels} />;
}
const chips = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-slot="thread-label"]')].map((chip) => `${chip.textContent?.trim()}:${chip.dataset.by}`);
const field = () => document.querySelector<HTMLElement>('[data-slot="thread-labels-field"]');
const input = () => field()!.querySelector<HTMLInputElement>('input[aria-label="Add a label"]')!;
const click = async (el: Element | null | undefined) => { await act(async () => { (el as HTMLElement).click(); await Promise.resolve(); }); };
const pressEnter = async (el: HTMLElement) => {
  await act(async () => { el.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); await Promise.resolve(); });
};

test("the + opens the field: every label with its ×, Enter adds, × removes, and a task's label is suggested", async () => {
  const calls = seed((call) => {
    if (call.method === "POST") return jsonResponse({ labels: [owner("ops"), agent("3.21"), owner(String(JSON.parse(String(call.init!.body)).name))] });
    if (call.method === "DELETE") return jsonResponse({ labels: [owner("ops")] });
    return undefined;
  }, [owner("ops"), agent("3.21")]);
  act(() => { useTaskBoardStore.getState().replaceAll([taskDto("tsk_a", { labels: [{ name: "billing", by: "owner" }] })]); });
  const { host } = mount(<Header threadId="thr_a" />);
  await click(host.querySelector('button[aria-label="Add a label"]'));
  await settleUntil(() => field() !== null, "the label field");
  expect(chips(field()!)).toEqual(["ops:owner", "3.21:agent"]);
  expect([...field()!.querySelectorAll("button[aria-label^='Remove label']")].map((b) => b.getAttribute("aria-label"))).toEqual(["Remove label ops", "Remove label 3.21"]);

  await typeInto(input(), "bil");
  const suggestions = () => [...document.querySelectorAll<HTMLElement>('[data-slot="thread-label-suggestion"]')].map((s) => s.textContent?.trim());
  expect(suggestions()).toEqual(["billing", 'Create "bil"']);
  await click(document.querySelector('[data-slot="thread-label-suggestion"]'));
  await settleUntil(() => labelsOf("thr_a")?.length === 3, "the suggested label on the thread");
  expect(labelCalls(calls)).toEqual(['POST /api/agents/manager/threads/thr_a/labels {"name":"billing"}']);
  expect(chips(host)).toEqual(["ops:owner", "3.21:agent", "billing:owner"]);

  await typeInto(input(), "voice");
  await pressEnter(input());
  await settleUntil(() => labelCalls(calls).length === 2, "the typed label sent");
  expect([labelCalls(calls)[1], input().value]).toEqual(['POST /api/agents/manager/threads/thr_a/labels {"name":"voice"}', ""]);

  await click(field()!.querySelector('[aria-label="Remove label 3.21"]'));
  await settleUntil(() => labelsOf("thr_a")?.length === 1, "the label removed");
  expect(labelCalls(calls)[2]).toBe("DELETE /api/agents/manager/threads/thr_a/labels/3.21");
  expect(chips(host)).toEqual(["ops:owner"]);
});

test("the chips open the field too, and an archived thread's labels are edited the same way", async () => {
  const calls = seed((call) => (call.method === "POST" ? jsonResponse({ labels: [owner("voice"), owner("ops")] }) : undefined));
  act(() => { useManagerThreadsStore.setState({ archived: [archivedEntry("thr_old", { labels: [owner("voice")] })] }); });
  const { host } = mount(<Header threadId="thr_old" />);
  await click(host.querySelector('[data-slot="thread-label"]'));
  await settleUntil(() => field() !== null, "the label field");
  await typeInto(input(), "ops");
  await pressEnter(input());
  await settleUntil(() => labelsOf("thr_old")?.length === 2, "the label on the archived thread");
  expect(labelCalls(calls)).toEqual(['POST /api/agents/manager/threads/thr_old/labels {"name":"ops"}']);
  expect(chips(host)).toEqual(["voice:owner", "ops:owner"]);
});

test("LabelChip includes the label name in tooltips and LabelField avoids overlapping .hit overhangs on remove buttons", async () => {
  seed(undefined, [owner("long-owner-label"), agent("agent-tag")]);
  const { host } = mount(<Header threadId="thr_a" />);
  const headerChips = [...host.querySelectorAll<HTMLElement>('[data-slot="thread-label"]')];
  expect(headerChips[0]!.getAttribute("title")).toBe("long-owner-label");
  expect(headerChips[1]!.getAttribute("title")).toContain("agent-tag");
  await click(host.querySelector('button[aria-label="Add a label"]'));
  await settleUntil(() => field() !== null, "the label field");
  const removeBtn = field()!.querySelector<HTMLButtonElement>('button[aria-label="Remove label long-owner-label"]')!;
  expect(removeBtn.className.split(/\s+/)).not.toContain("hit");
  expect(removeBtn.className.split(/\s+/)).toContain("shrink-0");
  expect(removeBtn.className).toContain("pointer-coarse:size-7");
  expect(host.querySelector('[data-slot="thread-labels"]')!.className).toContain("min-w-6");
});

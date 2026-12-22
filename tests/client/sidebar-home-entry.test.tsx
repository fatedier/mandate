import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MobileNav } from "@/shell/MobileNav";
import { useUIStore } from "@/store/ui";
import { useProjectsStore, type ProjectWorker, type Project } from "@/store/projects";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useThreadStatusStore } from "@/store/thread-status";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useSideChatsStore } from "@/store/side-chats";
import { useVoiceStore } from "@/store/voice";
import type { PersonalAgentDto } from "@shared/api/personal-agent";
import type { WaitingEntryDto } from "@shared/api/thread-status";
import { runCleanups } from "../helpers/cleanup.js";
import { mount, type Mounted } from "../helpers/mount.js";
import { stub } from "../helpers/typed.js";
// Home and New thread were two rows to one page, which read as a duplicate.
// New thread is now the one entry. It carries no count, open or collapsed:
// the threads listed under it show each one that waits. The phone's closed
// menu button shows only the personal agent's status dot (question/held/unread,
// not manager threads or side chats). The sidebar lists no workers: a worker
// is reached from its thread, and Home lists the ones that wait.

let view: Mounted | null = null;
afterEach(() => {
  // Unmount before the stores the sidebar reads are reset under it.
  runCleanups();
  act(() => {
    useUIStore.setState({ sidebarCollapsed: false });
    useProjectsStore.setState({ projects: [], byId: {}, bySlug: {} });
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false });
    useThreadStatusStore.getState().replace({ threads: [], waiting: [] });
    usePersonalAgentStore.setState({ agent: null });
    useSideChatsStore.setState({ sideChats: null });
    useVoiceStore.getState().stopVoice();
  });
  document.body.innerHTML = "";
});

const personalAgent = (over: Partial<PersonalAgentDto> = {}): PersonalAgentDto => ({
  threadId: "thr_g", name: "Jarvis", named: true, unread: false, voiceConfigured: true, lastVisibleSeq: 0, seenSeq: 0, questions: [], ...over
});

const broken = (i: number): WaitingEntryDto => ({
  key: `thread:t${i}:failed`, kind: "thread", waiting: "failed", threadId: `t${i}`, threadTitle: `Thread ${i}`,
  workerId: null, workerName: null, text: "provider returned 500", place: null
});

/** Three workers, all owned; `flagged` threads the server lists as broken. */
function seed(flagged: number, more: WaitingEntryDto[] = []) {
  const workers = Array.from({ length: 3 }, (_, i) => stub<ProjectWorker>({
    id: `f${i}`, name: `wkr-${i}`, tmuxWindowName: `w-${i}`, pinnedAt: null, ownerThreadId: "thr_a"
  }));
  useProjectsStore.setState({ projects: [stub<Project>({ id: "p1", name: "project-1", tmuxSessionName: "md-project-1", workers })] });
  act(() => useThreadStatusStore.getState().replace({ threads: [], waiting: [...Array.from({ length: flagged }, (_, i) => broken(i)), ...more] }));
}

function render(node: React.ReactNode, path: string) {
  view = mount(node, { path });
  return view.host;
}

test("the phone's menu button reflects only the personal agent's main conversation state", () => {
  const managerAsks: WaitingEntryDto = {
    key: "question:thr_a:input", kind: "question", waiting: "input", threadId: "thr_a", threadTitle: "project-1 3.22 release",
    workerId: null, workerName: null, text: "Tag 3.22 today? (+1 more)", place: null
  };
  seed(1, [managerAsks]);
  // An unread side chat alone does not light the menu button either.
  act(() => {
    usePersonalAgentStore.setState({ agent: personalAgent({ unread: false }) });
    useSideChatsStore.setState({
      sideChats: [{
        id: "thr_sc", title: "Side check", named: true, createdAt: "2026-10-02T11:00:00.000Z", lastActivityAt: "2026-10-02T12:00:00.000Z",
        lastVisibleSeq: 3, seenSeq: 1, working: false
      }]
    });
  });
  const phone = render(<MobileNav />, "/activity");
  const trigger = () => phone.querySelector<HTMLElement>('[aria-label="Open navigation"]')!;
  const dot = () => trigger().querySelector<HTMLElement>('[role="img"]');
  expect(dot() === null).toBe(true);
  expect(trigger().getAttribute("aria-describedby")).toBe(null);

  // Unread personal agent reply lights the review dot (when named) and links it via aria-describedby.
  act(() => usePersonalAgentStore.setState({ agent: personalAgent({ unread: true }) }));
  expect(dot()?.getAttribute("aria-label")).toBe("New reply");
  expect(dot()!.className.split(/\s+/)).toContain("bg-status-review");
  expect(trigger().getAttribute("aria-describedby")).toBe(dot()!.id);
  expect(dot()!.id.length).toBeGreaterThan(0);

  // Unnamed agent with unread does not light the unread dot.
  act(() => usePersonalAgentStore.setState({ agent: personalAgent({ name: "", named: false, unread: true }) }));
  expect(dot() === null).toBe(true);
  expect(trigger().getAttribute("aria-describedby")).toBe(null);

  // An unanswered question (or secret request) lights the yellow dot, even when unnamed and over unread.
  const question = { id: "q_1", question: "Now?", options: [], askedAt: "2026-10-02T12:00:00.000Z" };
  act(() => usePersonalAgentStore.setState({ agent: personalAgent({ name: "", named: false, unread: true, questions: [question] }) }));
  expect(dot()?.getAttribute("aria-label")).toBe("Needs your answer");
  expect(dot()!.className.split(/\s+/)).toContain("bg-status-input");

  act(() => usePersonalAgentStore.setState({ agent: personalAgent({ unread: true, secretRequests: 1 }) }));
  expect(dot()?.getAttribute("aria-label")).toBe("Needs your answer");
  expect(dot()!.className.split(/\s+/)).toContain("bg-status-input");

  // Held-back tool calls also light the yellow dot over unread.
  act(() => usePersonalAgentStore.setState({ agent: personalAgent({ unread: true, heldBack: { times: 3, reason: "Deletes shared files." } }) }));
  expect(dot()?.getAttribute("aria-label")).toBe("Needs you");
  expect(dot()!.className.split(/\s+/)).toContain("bg-status-input");

  // Active voice suppresses the menu button dot (MobileVoiceStrip already shows live voice),
  // and moving/stopping voice lets the unread dot return.
  act(() => {
    usePersonalAgentStore.setState({ agent: personalAgent({ unread: true }) });
    useVoiceStore.getState().startVoice();
    useVoiceStore.getState().setConnectionState("listening");
  });
  expect(dot() === null).toBe(true);
  act(() => useVoiceStore.getState().setConnectionState("moved"));
  expect(dot()?.getAttribute("aria-label")).toBe("New reply");
  act(() => useVoiceStore.getState().stopVoice());
  expect(dot()?.getAttribute("aria-label")).toBe("New reply");
});

import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { useWorkerQuestionTone } from "@/hooks/useWorkerQuestionTone";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useProjectsStore } from "@/store/projects";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { useThreadStatusStore } from "@/store/thread-status";
import type { WaitingEntryDto } from "@shared/api/thread-status";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";
afterEach(() => {
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false });
    useProjectsStore.getState().setProjectsState([]);
    useWorkerPlansStore.setState({ plans: new Map() });
    useThreadStatusStore.getState().replace({ threads: [], waiting: [] });
  });
});

const asking = (threadId: string): WaitingEntryDto => ({
  key: "worker:evict:input", kind: "worker", waiting: "input", threadId, threadTitle: "project-1 release",
  workerId: "evict", workerName: "evict", text: "Keep the old flag as an alias?", place: null
});

function Tone({ workerId }: { workerId: string }) {
  return <span>{useWorkerQuestionTone(workerId)}</span>;
}

test("a worker's question is the user's exactly while the server lists it", () => {
  const { host } = mount(<Tone workerId="evict" />);
  expect(host.textContent).toBe("manager");
  act(() => useThreadStatusStore.getState().replace({ threads: [], waiting: [asking("thr_a")] }));
  expect(host.textContent).toBe("user");
});

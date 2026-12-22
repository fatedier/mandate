import { expect, test } from "bun:test";
import { noteWorkingDirChanged } from "../src/server/modules/projects/working-dir-notes.js";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";

let env: StoresEnv | null = null;

const FROM = "/srv/checkouts/project-1-old";
const TO = "/srv/checkouts/project-1";

function setup(busy: (threadId: string) => boolean = () => false) {
  env = freshStoresEnv("md-workdir-notes-");
  const emitted: string[] = [];
  const projectId = seedProject(env.projects, { name: "project-1", workingDir: TO });
  const manager = env.agentStore.createManagerThread("Search timeout");
  const worker = (name: string, overrides: Parameters<typeof seedWorker>[2] = {}) =>
    seedWorker(env!.workers, projectId, { name, tmuxWindowName: name, ownerThreadId: manager.id, ...overrides });
  const notify = () => noteWorkingDirChanged({
    agentStore: env!.agentStore, workers: env!.workers,
    sse: { emit: (event, data) => { emitted.push(`${event}:${(data as { threadId: string }).threadId}`); } },
    isThreadBusy: busy
  }, { project: env!.projects.getById(projectId)!, from: FROM });
  const rows = (threadId: string) => env!.agentStore.getActiveMessages(threadId).filter((m) => m.source === "project-change");
  return { env, emitted, manager, worker, notify, rows };
}

test("a manager with several workers in the project's directory is told once, naming them; a worker that never had a chat is not written to", () => {
  const s = setup();
  const docs = s.worker("docs");
  s.worker("api");
  s.notify();
  expect(s.rows(s.manager.id).map((m) => m.content.type === "text" && m.content.text.split(". ").at(-1))).toStrictEqual([
    `Workers "api" and "docs" work in the project directory: panes already open in their windows keep running in ${FROM} until they are restarted.`
  ]);
  expect(s.env.agentStore.getThreadByScope("worker", docs)).toBeNull();
});

test("mid-turn the note waits in the mailbox for the next step and starts no turn", () => {
  const s = setup(() => true);
  const docs = s.worker("docs");
  const chat = s.env.agentStore.getOrCreateThread("worker", docs);
  s.notify();
  expect([s.rows(chat.id), s.rows(s.manager.id), s.emitted]).toEqual([[], [], []]);
  expect([s.env.agentStore.queuedMailboxSources(chat.id).length > 0, s.env.agentStore.queuedMailboxSources(s.manager.id).length > 0]).toEqual([false, false]);
  const wake = s.env.agentStore.createWake({ threadId: chat.id, reason: "user", triggerMessageId: null });
  expect(s.env.agentStore.drainMailboxToMessages(chat.id, wake.id).map((m) => m.source)).toEqual(["project-change"]);
});

import { expect, test } from "bun:test";
import { createUpwardInbox, type UpwardMessage } from "../src/server/modules/agent/upward-inbox.js";
import { mailboxWakeReason } from "../src/server/runtime/mailbox-wake-reason.js";
import { freshStoresEnv } from "./helpers/fixtures.js";

// The unified inbox: every message between agent levels goes in through one
// entry, which decides from its kind alone whether it wakes its receiver. A
// note never does; the other kinds do.

function setup(busy = false) {
  const env = freshStoresEnv("md-upward-inbox-");
  const manager = env.agentStore.createManagerThread("project-1 release");
  const emits: Array<{ event: string; data: unknown }> = [];
  const wakes: Array<[string, string]> = [];
  const inbox = createUpwardInbox({
    agentStore: env.agentStore,
    sse: { emit: (event: string, data: unknown) => { emits.push({ event, data }); } } as never,
    busy: () => busy,
    wake: (threadId, source) => { wakes.push([threadId, mailboxWakeReason([source])]); }
  });
  const message = (over: Partial<UpwardMessage> = {}): UpwardMessage => ({
    to: manager.id, kind: "report", key: "worker:wkr_notes", source: "worker-report", sourceThreadId: null,
    content: { type: "text", text: "[Worker report] Release notes: done — drafted.", metadata: { workerReport: { key: "done" } } },
    ...over
  });
  return { env, manager, emits, wakes, inbox, message };
}

test("a report is queued with a turn and wakes its receiver once, after the caller asks", () => {
  for (const [source, reason] of [["worker-report", "worker-report"], ["thread-notice", "thread-notice"], ["worker-message", "user"]] as const) {
    const s = setup();
    const posted = s.inbox.post(s.message({ source }));
    expect([posted.mailboxItem?.triggerTurn, posted.message, s.wakes]).toEqual([true, null, []]);
    posted.wake();
    expect(s.wakes).toEqual([[s.manager.id, reason]]);
  }
});

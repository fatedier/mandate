import { afterEach, beforeEach, expect, test } from "bun:test";
import { useCommandsStore } from "../../src/client/store/commands.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";

const LIST = [{ name: "/compact", description: "Summarize earlier messages to free up context", blocked: { running: "A turn is running" } }];
const thread = { type: "manager" as const, threadId: "thr_a" };
const worker = { type: "worker" as const, workerId: "f1" };

// Empty before each test as well as after: every file shares one process, and
// a file that draws a chat leaves its scopes' commands in the store (a worker
// f1's, read again here, was then never asked for).
beforeEach(() => {
  useCommandsStore.setState({ byScope: new Map(), noticeByScope: new Map() });
});

afterEach(() => {
  runCleanups();
  useCommandsStore.setState({ byScope: new Map(), noticeByScope: new Map() });
});

test("running a draft posts it whole with its attachment count, and a failed request is a refusal", async () => {
  let answer: () => Response = () => Response.json({ taken: true, message: "Nothing to compact yet." });
  const calls = mockFetch(({ method }) => (method === "POST" ? answer() : Response.json({ commands: LIST })));
  expect(await useCommandsStore.getState().run(worker, "/compact", 0)).toEqual({ taken: true, message: "Nothing to compact yet." });
  expect([calls[0]!.method, calls[0]!.url, JSON.parse(String(calls[0]!.init!.body))]).toStrictEqual(["POST", "/api/agents/workers/f1/commands", { text: "/compact", attachments: 0 }]);

  // A refusal is an answer, read as one.
  answer = () => Response.json({ taken: false, message: "A turn is running. Try again when it finishes." });
  expect(await useCommandsStore.getState().run(thread, "/compact now", 2)).toEqual({ taken: false, message: "A turn is running. Try again when it finishes." });
  expect(JSON.parse(String(calls[1]!.init!.body))).toEqual({ text: "/compact now", attachments: 2 });

  // The server could not be reached, or said no such thread: the draft stays, and it says why.
  answer = () => Response.json({ error: "open thread not found" }, { status: 404 });
  expect(await useCommandsStore.getState().run(thread, "/compact")).toEqual({ taken: false, message: "Couldn't run /compact: open thread not found" });
});

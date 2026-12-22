import { expect, test } from "bun:test";
import {
  cancelWake,
  deleteQueuedMessage,
  deleteThreadQueuedMessage,
  fetchThreadById,
  fetchThreadPage,
  postMessage,
  postThreadMessage
} from "@/store/agent-chat-api";
import { withFetch } from "../helpers/fetch.js";

const worker = { type: "worker", workerId: "f1" } as const;
const calls = [
  { name: "fetchThreadPage", run: () => fetchThreadPage(worker) },
  { name: "fetchThreadById", run: () => fetchThreadById("thread") },
  { name: "postMessage", run: () => postMessage(worker, "Hello", [], "request") },
  { name: "postThreadMessage", run: () => postThreadMessage("thread", "Hello", [], "request") },
  { name: "deleteQueuedMessage", run: () => deleteQueuedMessage(worker, "request") },
  { name: "cancelWake", run: () => cancelWake("wake") },
  { name: "deleteThreadQueuedMessage", run: () => deleteThreadQueuedMessage("thread", "request") }
];

// Each goes through readJson, whose error shapes api-json.test.ts covers: one
// case per function proves the wiring.
test.each(calls)("chat API $name reads its errors through readJson", async ({ run }) => {
  await withFetch(() => Response.json({ error: "Conversation unavailable" }), async () => {
    await expect(run()).rejects.toThrow("Conversation unavailable");
  });
});

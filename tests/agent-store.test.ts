import { expect, test } from "bun:test";
import { freshAgentEnv } from "./helpers/fixtures.js";
const freshStore = () => freshAgentEnv("md-agent-");

test("userWordsInRound: replies written outside any wake still end their rounds", () => {
  const { agentStore: store } = freshStore();
  const thread = store.createManagerThread("Docs overhaul");
  const say = (text: string) => store.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text } });
  const answer = (text: string) => store.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text } });
  say("First question.");
  answer("First answer.");
  say("Second question.");
  const reply = answer("Second answer.");
  expect(store.userWordsInRound(thread.id, reply.seq)).toEqual(["Second question."]);
});

// One turn's last words, read by the turn's own rows: a worker's report and
// its reply ask this at every turn end, whatever the conversation's length.
test("latestAssistantTextOfWake: the turn's newest reply with words, trimmed; none for a turn that wrote none", () => {
  const { agentStore: store } = freshStore();
  const thread = store.createManagerThread("Docs overhaul");
  const turn = (texts: Array<string | null>) => {
    const wake = store.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    for (const text of texts) {
      store.appendMessage({ threadId: thread.id, role: "assistant", source: "self", wakeId: wake.id, content: text === null
        ? { type: "assistant", toolCalls: [{ toolCallId: "c1", toolName: "bash", args: { command: "ls" } }] }
        : { type: "assistant", text } });
    }
    store.finishWake(wake.id, "finished");
    return wake.id;
  };
  const earlier = turn(["Earlier turn's words."]);
  const wake = turn(["Looking.", "  Found it: the flag stays.  ", null, "\n\t "]);
  const silent = turn([null]);
  expect(store.latestAssistantTextOfWake(thread.id, wake)).toBe("Found it: the flag stays.");
  expect(store.latestAssistantTextOfWake(thread.id, earlier)).toBe("Earlier turn's words.");
  expect(store.latestAssistantTextOfWake(thread.id, silent)).toBe(null);
});

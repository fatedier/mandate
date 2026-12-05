import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { AssistantMessage } from "@/routes/window/chat/AssistantMessage";
import { SecretRequestCard } from "@/routes/window/chat/SecretRequestCard";
import { toolResultsOf, transcriptItems } from "@/routes/window/chat/transcript-rows";
import { SecretsPane } from "@/routes/settings/SecretsPane";
import { markSecretRequestSettled, resetLocallySettledSecretRequests, useSecretRequests } from "@/routes/window/chat/useSecretRequests";
import { useConfirmStore } from "@/components/confirm-action";
import { api } from "@/lib/api-paths";
import type { AgentMessage } from "@/store/agent-chat";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useThreadStatusStore } from "@/store/thread-status";
import type { PersonalAgentDto } from "@shared/api/personal-agent";
import { secretSettledMetadata, type SecretRequestDto, type SecretRequestState, type SecretsDto } from "@shared/secrets";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, mountAsync, settleRounds, settleUntil, typeInto } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
  resetLocallySettledSecretRequests();
});

const at = (second: number) => `2026-01-12T14:00:${String(second).padStart(2, "0")}.000Z`;
const base = { threadId: "thr-1", sourceThreadId: null, source: "user", wakeId: "w1" } as const;
const askCall = (seq: number, callId: string, name: string): AgentMessage => ({
  ...base, id: `a${seq}`, seq, role: "assistant", createdAt: at(seq),
  content: { type: "assistant", text: "", toolCalls: [{ toolCallId: callId, toolName: "secrets", args: { action: "ask", name, for: "Example key", why: "To call the API." } }] }
} as AgentMessage);
const askResult = (seq: number, callId: string, requestId: string, name: string, isError = false): AgentMessage => ({
  ...base, id: `t${seq}`, seq, role: "tool", createdAt: at(seq),
  content: isError
    ? { type: "tool_result", toolCallId: callId, toolName: "secrets", result: "Use only letters, digits, -, _ and .", isError: true }
    : { type: "tool_result", toolCallId: callId, toolName: "secrets", result: { asked: true, requestId, name, for: "Example key", why: "To call the API.", replaces: false, replacesUpdatedAt: null }, isError: false }
} as AgentMessage);
const settled = (seq: number, requestId: string, name: string): AgentMessage => ({
  ...base, id: `s${seq}`, seq, role: "user", source: "secret", createdAt: at(seq),
  content: { type: "text", text: `[Secret saved] \`${name}\` is at \`~/.mandate/private/secrets/${name}\`.`, metadata: secretSettledMetadata(requestId, name, "saved") }
} as AgentMessage);

function renderAsk(messages: AgentMessage[], states?: Map<string, SecretRequestState>) {
  const [message] = messages.filter((m) => m.role === "assistant");
  return mount(
    <MemoryRouter>
      <AssistantMessage message={message!} toolResultsByCallId={toolResultsOf(messages)} activeToolCallId={null} {...(states ? { secretStates: states } : {})} />
    </MemoryRouter>
  ).host;
}

test("an ask that went through is one line naming the secret, open until it is settled, then how it ended", () => {
  const messages = [askCall(1, "c1", "example-api-key"), askResult(2, "c1", "sreq_1", "example-api-key")];
  const open = renderAsk(messages);
  const line = open.querySelector('[data-slot="secret-ask-line"]');
  expect(line?.getAttribute("data-state")).toBe("open");
  expect(line?.textContent).toBe("Asked for secretexample-api-key");
  expect(open.querySelector('[data-slot="tool-run"], [data-slot="call-status"]') === null).toBe(true);
  const saved = renderAsk(messages, new Map([["sreq_1", "saved"]]));
  expect(saved.querySelector('[data-slot="secret-ask-line"]')?.textContent).toBe("Asked for secretexample-api-key· Saved");
  const withdrawn = renderAsk(messages, new Map([["sreq_1", "withdrawn"]]));
  expect(withdrawn.querySelector('[data-slot="secret-ask-state"]')?.textContent).toBe("· Withdrawn");
});

test("a refused ask stays a call in its run, in words", () => {
  const host = renderAsk([askCall(1, "c1", "bad name"), askResult(2, "c1", "", "bad name", true)]);
  expect(host.querySelector('[data-slot="secret-ask-line"]') === null).toBe(true);
  expect(host.textContent ?? "").toContain("Asked for secret");
});

test("the row that settles a request is not drawn: its line says it", () => {
  const messages = [askCall(1, "c1", "example-api-key"), askResult(2, "c1", "sreq_1", "example-api-key"), settled(3, "sreq_1", "example-api-key")];
  const { renderItems } = transcriptItems(messages, new Map(), false);
  expect(renderItems.map((item) => item.kind === "msg" ? item.message.id : "pending")).toEqual(["a1"]);
});

const request: SecretRequestDto = {
  requestId: "sreq_1", name: "example-api-key", for: "Example key", why: "To call the API.",
  replaces: true, replacesUpdatedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), askedAt: at(2),
  dir: "~/.mandate-dev/private/secrets"
};

test("the card sends the typed value to the request, and a decline without one", async () => {
  const calls = mockFetch(() => jsonResponse({ outcome: "replaced" }));
  const { host } = mount(<SecretRequestCard request={request} agent="Juno" />);
  expect(host.textContent ?? "").toContain("Juno asks for a secret");
  expect(host.querySelector('[data-slot="secret-request-replaces"]')?.textContent).toBe("Replaces the saved value, changed 3d ago.");
  // Where this server keeps them, as its agents read them.
  expect(host.textContent ?? "").toContain("Saved as a file in ~/.mandate-dev/private/secrets/, not in the chat. Agents' commands can read it, so an agent could still print it.");
  const field = host.querySelector<HTMLTextAreaElement>('[data-slot="secret-request-value"]')!;
  const save = host.querySelector<HTMLButtonElement>('[data-slot="secret-request-save"]')!;
  // Nothing typed: Save sends nothing.
  act(() => save.click());
  expect(calls.length).toBe(0);
  await typeInto(field, "  sk-example-0123456789  ");
  act(() => save.click());
  await settleRounds();
  expect(calls.map((c) => [c.method, c.url, c.init?.body])).toEqual([["POST", api.secretRequest("sreq_1"), JSON.stringify({ value: "  sk-example-0123456789  " })]]);
  // Answered: the typed value is gone from the field.
  expect(field.value).toBe("");

  const declines = mockFetch(() => jsonResponse({ outcome: "declined" }));
  const second = mount(<SecretRequestCard request={{ ...request, requestId: "sreq_2" }} agent="Juno" />).host;
  act(() => second.querySelector<HTMLButtonElement>('[data-slot="secret-request-decline"]')!.click());
  await settleRounds();
  expect(declines.map((c) => [c.method, c.url, c.init?.body])).toEqual([["POST", api.secretRequest("sreq_2"), JSON.stringify({ decline: true })]]);
});

test("a refused answer says why, does not settle the card, and the card can be answered again", async () => {
  mockFetch(() => jsonResponse({ error: "This request was already answered or taken back." }, 409));
  const settledIds: string[] = [];
  const { host } = mount(<SecretRequestCard request={request} agent="Juno" onSettled={(id) => settledIds.push(id)} />);
  await typeInto(host.querySelector<HTMLTextAreaElement>('[data-slot="secret-request-value"]')!, "sk-example-0123456789");
  act(() => host.querySelector<HTMLButtonElement>('[data-slot="secret-request-save"]')!.click());
  await settleUntil(() => host.querySelector('[role="alert"]') !== null, "the refusal");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("This request was already answered or taken back.");
  expect(host.querySelector('[data-slot="secret-request-save"]')?.textContent).toBe("Save");
  expect(settledIds).toEqual([]);
});

const listed = (...names: string[]): SecretsDto => ({
  dir: "~/.mandate/private/secrets",
  secrets: names.map((name) => ({ name, for: `${name} for`, path: `~/.mandate/private/secrets/${name}`, updatedAt: at(1) }))
});
const buttonNamed = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;

test("Settings lists secrets without values, adds one by its name, and refuses a bad or taken name", async () => {
  const calls = mockFetch((call) => call.method === "PUT" ? jsonResponse(listed("example-api-key", "new-key")) : jsonResponse(listed("example-api-key")));
  const { host } = await mountAsync(<SecretsPane />);
  await settleUntil(() => host.querySelector('[data-slot="secret-row"]') !== null, "the list");
  expect([...host.querySelectorAll('[data-slot="secret-name"]')].map((n) => n.textContent)).toEqual(["example-api-key"]);
  act(() => buttonNamed(host, "Add secret").click());
  const [name, purpose] = [...host.querySelectorAll<HTMLInputElement>('[data-slot="secret-add"] input')];
  const value = host.querySelector<HTMLTextAreaElement>('[data-slot="secret-add"] textarea')!;
  await typeInto(name!, "bad name");
  expect(host.querySelector('[data-slot="secret-name-error"]')?.textContent).toBe("Use only letters, digits, -, _ and .");
  await typeInto(name!, "example-api-key");
  expect(host.querySelector('[data-slot="secret-name-error"]')?.textContent).toBe("A secret with this name exists. Replace it from its row.");
  await typeInto(name!, "new-key");
  await typeInto(purpose!, "A new key");
  await typeInto(value, "value-0123456789");
  act(() => buttonNamed(host.querySelector('[data-slot="secret-add"]')!, "Save").click());
  await settleUntil(() => host.querySelectorAll('[data-slot="secret-row"]').length === 2, "the new row");
  const put = calls.find((c) => c.method === "PUT")!;
  expect([put.url, put.init?.body]).toEqual([api.secret("new-key"), JSON.stringify({ value: "value-0123456789", for: "A new key", create: true })]);
  expect(host.querySelector('[data-slot="secret-add"]') === null).toBe(true);
});

test("Settings deletes a secret once asked, and shows the empty list", async () => {
  const calls = mockFetch((call) => jsonResponse(call.method === "DELETE" ? listed() : listed("example-api-key")));
  const { host } = await mountAsync(<SecretsPane />);
  await settleUntil(() => host.querySelector('[data-slot="secret-row"]') !== null, "the list");
  act(() => buttonNamed(host, "Delete").click());
  await settleUntil(() => useConfirmStore.getState().pending !== null, "the confirmation");
  expect(useConfirmStore.getState().pending?.title).toBe("Delete example-api-key?");
  act(() => useConfirmStore.getState().resolve(true));
  await settleUntil(() => host.querySelector('[data-slot="secrets-empty"]') !== null, "the empty list");
  expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([api.secret("example-api-key")]);
  expect(host.querySelector('[data-slot="secrets-empty"]')?.textContent?.trim()).toBe("No secrets yet. Add one here, or an agent asks you for one when it needs it.");
});

function Requests({ threadId, messages }: { threadId: string; messages: AgentMessage[] }) {
  const requests = useSecretRequests(threadId, messages);
  return <ul>{requests.map((r) => <li key={r.requestId} data-request={r.requestId}>{r.name}</li>)}</ul>;
}

test("a conversation's waiting requests come from the server, even with the ask not loaded; a settling row loaded since has the last word", async () => {
  const calls = mockFetch(() => jsonResponse({ requests: [request] }));
  const { host, rerender } = await mountAsync(<Requests threadId="thr-1" messages={[]} />);
  await settleUntil(() => host.querySelector("[data-request]") !== null, "the server's request");
  expect(calls.map((c) => c.url)).toEqual([api.secretRequests("thr-1")]);
  expect(host.textContent).toBe("example-api-key");
  // Its answer lands: the card goes at once, whatever the server said before.
  rerender(<Requests threadId="thr-1" messages={[askCall(1, "c1", "example-api-key"), askResult(2, "c1", "sreq_1", "example-api-key"), settled(3, "sreq_1", "example-api-key")]} />);
  expect(host.querySelector("[data-request]") === null).toBe(true);
  await settleRounds();
  expect(calls.length).toBe(2);
});

test("an ask the server has answered stays closed though its settling row is not loaded yet; one asked since shows at once", async () => {
  let answer: (r: Response) => void = () => {};
  const calls = mockFetch((_, index) => index === 0 ? jsonResponse({ requests: [] }) : new Promise<Response>((resolve) => { answer = resolve; }));
  const asked = [askCall(1, "c1", "example-api-key"), askResult(2, "c1", "sreq_1", "example-api-key")];
  const { host, rerender } = await mountAsync(<Requests threadId="thr-1" messages={asked} />);
  await settleRounds();
  expect([calls.length, host.querySelector("[data-request]") === null]).toEqual([1, true]);
  // A new ask lands: shown from its row while the server is asked again.
  rerender(<Requests threadId="thr-1" messages={[...asked, askCall(3, "c2", "other-key"), askResult(4, "c2", "sreq_2", "other-key")]} />);
  expect([...host.querySelectorAll("[data-request]")].map((li) => li.getAttribute("data-request"))).toEqual(["sreq_2"]);
  answer(jsonResponse({ requests: [] }));
  await settleRounds();
  expect(host.querySelector("[data-request]") === null).toBe(true);
});

test("a settling row clears its card though the ask it settles is not loaded", async () => {
  mockFetch(() => jsonResponse({ requests: [request] }));
  const { host, rerender } = await mountAsync(<Requests threadId="thr-1" messages={[]} />);
  await settleUntil(() => host.querySelector("[data-request]") !== null, "the server's request");
  rerender(<Requests threadId="thr-1" messages={[settled(9, "sreq_1", "example-api-key")]} />);
  expect(host.querySelector("[data-request]") === null).toBe(true);
});

test("a read of the requests that fails is tried again, so a request outside the loaded rows still shows", async () => {
  const calls = mockFetch((_, index) => index === 0 ? new Response("down", { status: 503 }) : jsonResponse({ requests: [request] }));
  function Retrying() {
    const requests = useSecretRequests("thr-1", [], { retryMs: 5 });
    return <ul>{requests.map((r) => <li key={r.requestId} data-request={r.requestId}>{r.name}</li>)}</ul>;
  }
  const { host } = await mountAsync(<Retrying />);
  await settleUntil(() => host.querySelector("[data-request]") !== null, "the request, read again");
  expect(calls.map((c) => c.url)).toEqual([api.secretRequests("thr-1"), api.secretRequests("thr-1")]);
});

test("a same-thread withdraw tool result and a cross-thread withdrawn row clear the card immediately", async () => {
  mockFetch(() => jsonResponse({ requests: [request] }));
  const { host, rerender } = await mountAsync(<Requests threadId="thr-1" messages={[]} />);
  await settleUntil(() => host.querySelector("[data-request]") !== null, "the server's request");
  const selfWithdraw: AgentMessage = {
    ...base, id: "tw1", seq: 10, role: "tool", createdAt: at(10),
    content: { type: "tool_result", toolCallId: "cw1", toolName: "secrets", result: { withdrawn: true, requestId: "sreq_1", name: "example-api-key", threadId: "thr-1" }, isError: false }
  } as AgentMessage;
  rerender(<Requests threadId="thr-1" messages={[selfWithdraw]} />);
  expect(host.querySelector("[data-request]") === null).toBe(true);
  await settleRounds();

  const crossWithdraw: AgentMessage = {
    ...base, id: "sw1", seq: 11, role: "user", source: "secret", createdAt: at(11),
    content: { type: "text", text: "[Secret withdrawn] Request for `example-api-key` was withdrawn by the personal agent.", metadata: secretSettledMetadata("sreq_1", "example-api-key", "withdrawn") }
  } as AgentMessage;
  expect(transcriptItems([crossWithdraw], new Map(), false).renderItems).toEqual([]);
  rerender(<Requests threadId="thr-1" messages={[crossWithdraw]} />);
  expect(host.querySelector("[data-request]") === null).toBe(true);
  await settleRounds();
});

test("a cross-thread withdraw on another thread does not close this thread's own card, and threadStatus updates refresh a busy target", async () => {
  useThreadStatusStore.setState({
    states: new Map(),
    waiting: [{ key: "question:thr-1:input", kind: "question", waiting: "input", threadId: "thr-1", threadTitle: "Release", workerId: null, workerName: null, text: "Asks for secret example-api-key", place: null }]
  });
  let open = [request];
  const calls = mockFetch(() => jsonResponse({ requests: open }));
  try {
    const { host, rerender } = await mountAsync(<Requests threadId="thr-1" messages={[]} />);
    await settleUntil(() => host.querySelector("[data-request]") !== null, "the open card");
    // A withdrawal for another thread does not trigger a false close or refetch here.
    const otherWithdraw: AgentMessage = {
      ...base, id: "tw2", seq: 12, role: "tool", createdAt: at(12),
      content: { type: "tool_result", toolCallId: "cw2", toolName: "secrets", result: { withdrawn: true, requestId: "sreq_other", name: "example-api-key", threadId: "thr-other" }, isError: false }
    } as AgentMessage;
    rerender(<Requests threadId="thr-1" messages={[otherWithdraw]} />);
    expect(host.querySelector("[data-request]")?.getAttribute("data-request")).toBe("sreq_1");
    expect(calls.length).toBe(1);

    // When threadStatus drops the waiting entry (e.g. cross-thread withdraw while busy), the card refreshes and clears.
    open = [];
    act(() => { useThreadStatusStore.getState().replace({ threads: [], waiting: [] }); });
    await settleUntil(() => host.querySelector("[data-request]") === null, "card cleared after threadStatus");
    expect(calls.length).toBe(2);
  } finally {
    useThreadStatusStore.setState({ states: new Map(), waiting: [] });
  }
});

test("answering or declining a card dismisses it at once and keeps it dismissed across remounts while the turn runs", async () => {
  const secondRequest: SecretRequestDto = { ...request, requestId: "sreq_2", name: "second-key" };
  let blockNextGet = false;
  mockFetch((call) => {
    if (call.method === "GET") {
      if (blockNextGet) return new Promise<Response>(() => {});
      return jsonResponse({ requests: [request, secondRequest] });
    }
    return jsonResponse({ outcome: String(call.init?.body ?? "").includes("decline") ? "declined" : "saved" });
  });
  const asked = [
    askCall(1, "c1", "example-api-key"),
    askResult(2, "c1", "sreq_1", "example-api-key"),
    askCall(3, "c2", "second-key"),
    askResult(4, "c2", "sreq_2", "second-key")
  ];
  function ConversationCards() {
    const requests = useSecretRequests("thr-1", asked);
    return (
      <div>
        {requests.map((entry) => (
          <SecretRequestCard
            key={entry.requestId}
            request={entry}
            agent="Juno"
            onSettled={markSecretRequestSettled}
          />
        ))}
      </div>
    );
  }
  const firstMount = await mountAsync(<ConversationCards />);
  await settleUntil(() => firstMount.host.querySelectorAll('[data-slot="secret-request"]').length === 2, "both cards");

  const firstCard = firstMount.host.querySelector<HTMLElement>('[data-request-id="sreq_1"]')!;
  await typeInto(firstCard.querySelector<HTMLTextAreaElement>('[data-slot="secret-request-value"]')!, "sk-example-0123456789");
  act(() => firstCard.querySelector<HTMLButtonElement>('[data-slot="secret-request-save"]')!.click());
  await settleUntil(() => firstMount.host.querySelector('[data-request-id="sreq_1"]') === null, "saved card dismissed");
  expect([...firstMount.host.querySelectorAll('[data-slot="secret-request"]')].map((el) => el.getAttribute("data-request-id"))).toEqual(["sreq_2"]);

  const secondCard = firstMount.host.querySelector<HTMLElement>('[data-request-id="sreq_2"]')!;
  act(() => secondCard.querySelector<HTMLButtonElement>('[data-slot="secret-request-decline"]')!.click());
  await settleUntil(() => firstMount.host.querySelector('[data-slot="secret-request"]') === null, "declined card dismissed");

  // Navigating away and back before the server GET resolves must not resurrect either card from the cached ask rows.
  firstMount.unmount();
  blockNextGet = true;
  const remount = await mountAsync(<ConversationCards />);
  expect(remount.host.querySelector('[data-slot="secret-request"]') === null).toBe(true);
});

test("reconnecting the SSE stream refreshes open secret requests even when summary counts did not change", async () => {
  let open: SecretRequestDto[] = [request];
  const calls = mockFetch(() => jsonResponse({ requests: open }));
  const { host } = await mountAsync(<Requests threadId="thr-1" messages={[]} />);
  await settleUntil(() => host.querySelector("[data-request]") !== null, "open card before disconnect");
  expect(calls.length).toBe(1);

  open = [];
  act(() => { window.dispatchEvent(new CustomEvent("mandate:sse-open")); });
  await settleUntil(() => host.querySelector("[data-request]") === null, "card reconciled on sse reconnect");
  await settleRounds();
  expect(calls.length).toBe(2);
});

const personalAgentDto = (overrides: Partial<PersonalAgentDto> = {}): PersonalAgentDto => ({
  threadId: "thr-personal",
  name: "Juno",
  named: true,
  unread: false,
  voiceConfigured: false,
  lastVisibleSeq: 1,
  seenSeq: 1,
  questions: [],
  secretRequests: 1,
  heldBack: null,
  ...overrides
});

test("a personal agent conversation refreshes when its store or threadStatus agent entry changes, without refetching manager threads", async () => {
  usePersonalAgentStore.setState({ agent: personalAgentDto({ secretRequests: 1 }) });
  useThreadStatusStore.setState({
    states: new Map(),
    waiting: [{ key: "agent:agent:input", kind: "agent", waiting: "input", threadId: null, threadTitle: null, workerId: null, workerName: null, text: "Asks for secret example-api-key", place: null }]
  });
  let openPersonal: SecretRequestDto[] = [request];
  const secondRequest: SecretRequestDto = { ...request, requestId: "sreq_2", name: "other-key" };
  const calls = mockFetch((call) => jsonResponse({ requests: call.url === api.secretRequests("thr-personal") ? openPersonal : [request] }));
  try {
    const personal = await mountAsync(<Requests threadId="thr-personal" messages={[]} />);
    await settleUntil(() => personal.host.querySelector("[data-request]") !== null, "personal open card");
    const manager = await mountAsync(<Requests threadId="thr-manager" messages={[]} />);
    await settleUntil(() => manager.host.querySelector("[data-request]") !== null, "manager open card");
    expect(calls.filter((c) => c.url === api.secretRequests("thr-personal")).length).toBe(1);
    expect(calls.filter((c) => c.url === api.secretRequests("thr-manager")).length).toBe(1);

    // Another request replaces the personal agent's open ask (same count, new agent waiting text).
    openPersonal = [secondRequest];
    act(() => {
      useThreadStatusStore.getState().replace({
        threads: [],
        waiting: [{ key: "agent:agent:input", kind: "agent", waiting: "input", threadId: null, threadTitle: null, workerId: null, workerName: null, text: "Asks for secret other-key", place: null }]
      });
    });
    await settleUntil(() => personal.host.querySelector('[data-request="sreq_2"]') !== null, "replacement card loaded");
    await settleRounds();
    expect(calls.filter((c) => c.url === api.secretRequests("thr-manager")).length).toBe(1);

    // Another tab answers the personal agent's secret while its turn is still running: personalAgent store drops count to 0.
    openPersonal = [];
    act(() => { usePersonalAgentStore.getState().setAgent(personalAgentDto({ secretRequests: 0 })); });
    await settleUntil(() => personal.host.querySelector("[data-request]") === null, "personal card cleared");
    await settleRounds();
    expect(calls.filter((c) => c.url === api.secretRequests("thr-manager")).length).toBe(1);
  } finally {
    act(() => {
      usePersonalAgentStore.setState({ agent: null });
      useThreadStatusStore.setState({ states: new Map(), waiting: [] });
    });
  }
});

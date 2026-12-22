import { afterEach, expect, test } from "bun:test";
import { mount } from "../helpers/mount.js";
import { runCleanups } from "../helpers/cleanup.js";
import { PersonalAgentRow } from "@/shell/PersonalAgentRow";
import { usePersonalAgentStore } from "@/store/personal-agent";
import type { PersonalAgentDto } from "@shared/api/personal-agent";

afterEach(() => { runCleanups(); usePersonalAgentStore.setState({ agent: null, handoffs: new Map() }); });

const agent = (over: Partial<PersonalAgentDto>): PersonalAgentDto => ({ threadId: "thr_g", name: "", named: false, unread: false, voiceConfigured: true, lastVisibleSeq: 0, seenSeq: 0, questions: [], ...over });

test("the event stream keeps the mounted row and the handoffs current", async () => {
  const { attachSnapshotSseListeners } = await import("@/lib/snapshot-sse-listeners");
  const { act } = await import("react");
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  const send = (event: string, data: unknown) => act(() => { source.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) })); });
  const { host } = mount(<PersonalAgentRow current={false} />, { path: "/home" });
  const row = () => host.querySelector('[data-slot="personal-agent"]')!;
  expect(row().textContent).toContain("Personal agent");
  // The connect burst: a named agent replaces "Personal agent" and its New tag.
  send("personalAgent", { agent: agent({ name: "Jarvis", named: true }) });
  expect(row().textContent).toContain("Jarvis");
  expect(Boolean(row().querySelector('[data-slot="personal-agent-new"]'))).toBe(false);
  send("personalAgentUpdated", { agent: agent({ name: "Friday", named: true }) });
  expect(row().textContent).toContain("Friday");
  expect(Boolean(row().querySelector('[data-slot="personal-agent-new"]'))).toBe(false);
  expect(Boolean(row().querySelector('[data-slot="personal-agent-unread"]'))).toBe(false);
  send("personalAgentUpdated", { agent: agent({ name: "Friday", named: true, unread: true }) });
  expect(Boolean(row().querySelector('[data-slot="personal-agent-unread"]'))).toBe(true);
  send("personalHandoffUpdated", { handoff: { id: "hof_1", state: "replied" } });
  expect(usePersonalAgentStore.getState().handoffs.get("hof_1")?.state).toBe("replied");
});

test("a request for a secret it made puts the needs-you dot on its row, as a question does", () => {
  usePersonalAgentStore.getState().setAgent(agent({ name: "Jarvis", named: true, unread: true, secretRequests: 1 }));
  const { host } = mount(<PersonalAgentRow current={false} />, { path: "/home" });
  const row = host.querySelector('[data-slot="personal-agent"]')!;
  expect(row.querySelector('[data-slot="personal-agent-question"]')?.getAttribute("aria-label")).toBe("Needs your answer");
  expect(row.querySelector('[data-slot="personal-agent-unread"]') === null).toBe(true);
});

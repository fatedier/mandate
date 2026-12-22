import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { MarkdownView } from "@/components/MarkdownView";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useThreadStatusStore } from "@/store/thread-status";
import { useThreadTabsStore } from "@/store/thread-tabs";
import type { ArchivedThreadDto } from "@shared/api/agents";
import { runCleanups } from "../helpers/cleanup.js";
import { dutySummaryDto, managerThreadDto, scheduleDto } from "../helpers/client-builders.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, settleUntil } from "../helpers/mount.js";

// A manager thread named in an agent's reply: a chip that follows the thread.

afterEach(() => {
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), archived: [], loaded: false, archivedLoaded: false });
    useThreadStatusStore.setState({ states: new Map() });
    useThreadTabsStore.setState({ tabs: null, latest: 0, applied: 0 });
    useAgentPageUi.setState({ open: true, tabs: [], active: "page", narrowView: "chat" });
  });
});

const A = "thr_aaaaaaaaaaa";
const B = "thr_bbbbbbbbbbb";
const C = "thr_ccccccccccc";
const D = "thr_ddddddddddd";
const AT = "2026-11-20T09:00:00.000Z";

function archivedDto(id: string, title: string): ArchivedThreadDto {
  return {
    id,
    title,
    archivedAt: AT,
    lastActivityAt: AT,
    workers: 0,
    canvases: 0,
    labels: [],
    projects: []
  };
}

let at = "";
function Where() {
  const location = useLocation();
  at = `${location.pathname}${location.search}`;
  return null;
}

function render(text: string, path = "/threads/thr_here0000001", opts: { fromWeb?: boolean; inline?: boolean } = {}) {
  return mount(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route path="*" element={<><MarkdownView text={text} {...opts} /><Where /></>} /></Routes>
    </MemoryRouter>
  ).host;
}

const chips = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('[data-slot="thread-chip"]')];
const scheduleChips = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('[data-slot="schedule-ref-chip"]')];

test("an agent reply's thread links, bare paths, bare ids and known inline code render as live thread chips", async () => {
  act(() => {
    useManagerThreadsStore.setState({
      threads: new Map([
        [A, managerThreadDto(A, { title: "Terminal layout tuning" })],
        [B, managerThreadDto(B, { title: "Docs overhaul" })]
      ]),
      archived: [archivedDto(C, "Old migration")]
    });
    useThreadStatusStore.setState({ states: new Map([[A, "working"], [B, "idle"]]) });
  });

  const host = render(`Sent to [old label](/threads/${A}); see /threads/${B}, 线程${A}已完成, \`${B}\` and archived \`/threads/${C}\`.`);
  expect(chips(host).map((c) => c.getAttribute("data-nav-to"))).toEqual([
    `/threads/${A}`,
    `/threads/${B}`,
    `/threads/${A}`,
    `/threads/${B}`,
    `/threads/${C}`
  ]);

  const [aLink, bPath, aBare, bCode, cArchived] = chips(host);
  // Live title from the store overrides stale link text.
  expect(aLink!.querySelector('[data-slot="thread-chip-title"]')?.textContent).toBe("Terminal layout tuning");
  expect(aLink!.querySelector('[role="img"]')?.getAttribute("data-mark")).toBe("pulse");
  expect(bPath!.querySelector('[data-slot="thread-chip-title"]')?.textContent).toBe("Docs overhaul");
  expect(bPath!.querySelector('[data-slot="idle-ring"]') !== null).toBe(true);
  expect(aBare!.querySelector('[data-slot="thread-chip-title"]')?.textContent).toBe("Terminal layout tuning");
  expect(bCode!.querySelector('[data-slot="thread-chip-title"]')?.textContent).toBe("Docs overhaul");
  expect(cArchived!.querySelector('[data-slot="thread-chip-title"]')?.textContent).toBe("Old migration");
  expect(cArchived!.querySelector('[data-slot="thread-chip-mark"]')?.textContent).toBe("Archived");
  expect(cArchived!.querySelector('[role="img"]') === null).toBe(true);

  // Follows live status and title updates.
  act(() => {
    useThreadStatusStore.setState({ states: new Map([[A, "needs_you"], [B, "idle"]]) });
    useManagerThreadsStore.getState().upsert(managerThreadDto(A, { title: "Terminal polish" }));
  });
  expect(chips(host)[0]!.querySelector('[data-slot="thread-chip-title"]')?.textContent).toBe("Terminal polish");
  expect(chips(host)[0]!.querySelector('[role="img"]')?.getAttribute("data-mark")).toBe("dot");

  // Pressed outside /agent, navigates to the thread's page.
  await act(async () => { chips(host)[1]!.click(); });
  expect(at).toBe(`/threads/${B}`);
});

test("an unknown thread link keeps its words, bare id falls back to its id, and unknown inline code stays code", () => {
  const host = render(`Link [the old one](/threads/${D}), bare ${D}, and code \`${D}\` or \`/threads/${D}\`.`);
  expect(chips(host).map((c) => c.querySelector('[data-slot="thread-chip-title"]')?.textContent)).toEqual(["the old one", D]);
  expect([...host.querySelectorAll("code")].map((c) => c.textContent)).toEqual([D, `/threads/${D}`]);
});

const SCH_A = "sch_4fa7GTYODyY";
const SCH_B = "sch_bbbbbbbbbbb";
const SCH_UNKNOWN = "sch_zzzzzzzzzzz";

test("duty threads show a duty icon and live failing/paused marks on ThreadChip", () => {
  act(() => {
    useManagerThreadsStore.setState({
      threads: new Map([
        [A, managerThreadDto(A, {
          title: "Nightly test cleanup",
          duty: dutySummaryDto({ schedules: [scheduleDto(SCH_A, { threadId: A, name: "AIGateway nightly cleanup" })] })
        })],
        [B, managerThreadDto(B, {
          title: "Paused duty",
          duty: dutySummaryDto({ schedules: [scheduleDto(SCH_B, { threadId: B, status: "paused" })] })
        })]
      ]),
      archived: []
    });
  });

  const host = render(`Active ${A} and paused ${B}.`);
  const [active, paused] = chips(host);
  expect(active!.querySelector('[data-slot="thread-chip-duty-icon"]') !== null).toBe(true);
  expect(active!.querySelector('[data-slot="idle-ring"]') === null).toBe(true);
  expect(active!.querySelector('[data-slot="thread-chip-mark"]') === null).toBe(true);
  expect(paused!.querySelector('[data-slot="thread-chip-duty-icon"]') !== null).toBe(true);
  expect(paused!.querySelector('[data-slot="thread-chip-mark"]')?.textContent).toBe("Paused");

  // Failing schedule lights the duty thread chip with a failing mark and red dot.
  act(() => {
    useManagerThreadsStore.getState().upsert(managerThreadDto(A, {
      title: "Nightly test cleanup",
      duty: dutySummaryDto({ schedules: [scheduleDto(SCH_A, { threadId: A, consecutiveFailures: 2 })] })
    }));
  });
  expect(chips(host)[0]!.querySelector('[data-slot="thread-chip-mark"]')?.textContent).toBe("Failing");
  expect(chips(host)[0]!.querySelector('[role="img"]')?.getAttribute("data-mark")).toBe("dot");
});

test("on desktop /agent, pressing a schedule chip opens its owning duty thread beside the agent", async () => {
  act(() => {
    useManagerThreadsStore.setState({
      threads: new Map([
        [A, managerThreadDto(A, {
          title: "Nightly test cleanup",
          duty: dutySummaryDto({ schedules: [scheduleDto(SCH_A, { threadId: A, name: "Nightly cleanup" })] })
        })]
      ]),
      archived: []
    });
  });
  mockFetch((call) => {
    const path = new URL(call.url, "http://x").pathname;
    if (path === "/api/agents/personal/thread-tabs" && call.method === "POST") {
      return jsonResponse({ tabs: [{ threadId: A, createdAt: AT }] });
    }
    return jsonResponse({}, 404);
  });

  const host = render(`Check \`${SCH_A}\`.`, "/agent");
  await act(async () => { scheduleChips(host)[0]!.click(); });
  await settleUntil(() => useAgentPageUi.getState().active === `thread:${A}`, "duty thread opened beside agent");
  expect(at).toBe("/agent");
});

test("unknown schedule ids stay plain text or code, and embedded/web/inline tokens are not chips", () => {
  act(() => {
    useManagerThreadsStore.setState({
      threads: new Map([
        [A, managerThreadDto(A, {
          title: "Nightly test cleanup",
          duty: dutySummaryDto({ schedules: [scheduleDto(SCH_A, { threadId: A, name: "Nightly cleanup" })] })
        })]
      ]),
      archived: []
    });
  });

  const unknownHost = render(`Bare ${SCH_UNKNOWN} and code \`${SCH_UNKNOWN}\`.`);
  expect(scheduleChips(unknownHost).length).toBe(0);
  expect(unknownHost.querySelectorAll("a").length).toBe(0);
  expect([...unknownHost.querySelectorAll("code")].map((c) => c.textContent)).toEqual([SCH_UNKNOWN]);
  expect(unknownHost.textContent).toContain(`Bare ${SCH_UNKNOWN} and code ${SCH_UNKNOWN}.`);

  const embeddedHost = render([
    `foo_${SCH_A} and docs/${SCH_A} and /duty?schedule=${SCH_A} and ${SCH_A}.json and ${SCH_A}?x=1`,
    "",
    "```",
    SCH_A,
    "```"
  ].join("\n"));
  expect(scheduleChips(embeddedHost).length).toBe(0);

  const webHost = render(`See ${SCH_A} and \`${SCH_A}\`.`, "/threads/thr_here0000001", { fromWeb: true });
  expect(scheduleChips(webHost).length).toBe(0);

  const inlineHost = render(`See ${SCH_A} and \`${SCH_A}\`.`, "/threads/thr_here0000001", { inline: true });
  expect(scheduleChips(inlineHost).length).toBe(0);
});

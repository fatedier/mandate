import { afterEach, describe, expect, test } from "bun:test";
import { act, useEffect, type ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { WorkerRow } from "../src/client/routes/projects/WorkerRow.js";
import type { ProjectWorker } from "../src/client/store/projects";
import type { WorkItemDto } from "../src/shared/api/work-items";
import { emptyPlan, type PlanStepStatus } from "../src/shared/api/plans";
import { useWorkerPlansStore } from "../src/client/store/worker-plans";
import { useSnapshotStore } from "../src/client/store/snapshot";
import { useWakeActivityStore } from "../src/client/store/wake-activity";
import { attachSnapshotSseListeners } from "../src/client/lib/snapshot-sse-listeners";
import { SSE_EVENTS } from "../src/shared/api-contracts";
import { fakePhoneWidth } from "./helpers/fake-phone-width.js";
import { onCleanup, runCleanups } from "./helpers/cleanup.js";
import { mount, type Mounted } from "./helpers/mount.js";
import { clientWorker } from "./helpers/client-builders.js";

/** className of `node` plus every ancestor up to, but excluding, `stop`. */
function gateChain(node: Element, stop: Element): string {
  const parts: string[] = [];
  let cur: Element | null = node;
  while (cur && cur !== stop) {
    parts.push(typeof cur.className === "string" ? cur.className : "");
    cur = cur.parentElement;
  }
  return parts.join(" ");
}

describe("WorkerRow, passive variant", () => {
  afterEach(() => {
    // Unmount before the plans the rows read are reset under them.
    runCleanups();
    useWorkerPlansStore.setState({ plans: new Map() });
  });

  function makeWorker(overrides: Partial<ProjectWorker> = {}): ProjectWorker {
    return clientWorker("f-1", {
      projectId: "p", name: "wkr-foo", tmuxWindowName: "wkr-foo-window",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      ownerThreadId: null,
      ...overrides
    });
  }

  function makeItem(overrides: Partial<WorkItemDto> = {}): WorkItemDto {
    return {
      id: "wi-1", workerId: "f-1", projectId: "p",
      // As every item is written: titled by its worker's name.
      title: "wkr-foo",
      lastActivityAt: "2026-05-19T00:00:00Z",
      createdAt: "2026-05-19T00:00:00Z", updatedAt: "2026-05-19T00:00:00Z",
      failedAt: null, failedMessage: null, failedKind: null,
      ...overrides
    };
  }

  // ── row actions per breakpoint ─────────────────────────────────────────────
  // Which controls a row carries is decided by rendering on `useIsMobile()`, not
  // by CSS gates, so a phone test must narrow the window BEFORE mount
  // (fakePhoneWidth) and a desktop test simply mounts at happy-dom's 1024px.
  // happy-dom applies no stylesheet, so the one CSS gate that remains — the
  // hover slot's `md:group-hover:opacity-100` — is asserted through the utility
  // that sets it, always positively (an absent class proves nothing).

  function byLabel(root: HTMLElement, label: string | RegExp): HTMLButtonElement[] {
    return Array.from(root.getElementsByTagName("button")).filter((b) => {
      const value = b.getAttribute("aria-label") ?? "";
      return typeof label === "string" ? value === label : label.test(value);
    });
  }

  const chatControls = (root: HTMLElement) => byLabel(root, "Open worker");

  test("tapping Chat promotes the item and does not navigate the row", () => {
    let promoted = 0;
    let path = "";
    let escaped = 0;

    // The React root is nested one level down so a native listener above it can
    // observe whether the click escaped the card at all.
    const outer = document.createElement("div");
    document.body.appendChild(outer);
    onCleanup(() => outer.remove());
    outer.addEventListener("click", () => { escaped++; });

    function LocationProbe() {
      const location = useLocation();
      useEffect(() => { path = location.pathname; }, [location.pathname]);
      return null;
    }

    const { host } = mount(
      <MemoryRouter initialEntries={["/projects"]}>
        <LocationProbe />
        <WorkerRow variant="passive"
          projectSlug="proj"
          worker={makeWorker({ tmuxWindowName: "win-9" })}
          item={makeItem()}
          paneStatus={null}
          onTogglePin={() => {}}
          onPromote={() => { promoted++; }}
        />
      </MemoryRouter>,
      { parent: outer }
    );
    expect(path).toBe("/projects");

    const chat = chatControls(host)[0];
    expect(chat).toBeDefined();

    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => { chat!.dispatchEvent(event); });

    expect(promoted).toBe(1);
    // preventDefault is what actually stops the Link: react-router's click
    // handler returns early on an already-defaultPrevented event.
    expect(event.defaultPrevented).toBe(true);
    // stopPropagation is what keeps the click from reaching anything above.
    expect(escaped).toBe(0);
    // And the router never moved.
    expect(path).toBe("/projects");
  });

});

describe("WorkerRow, top variant", () => {
  function makeWorker(overrides: Partial<ProjectWorker> = {}): ProjectWorker {
    return clientWorker("f-1", {
      projectId: "p", name: "wkr-login", tmuxWindowName: "login",
      createdAt: "2026-05-19T00:00:00Z", updatedAt: "2026-05-19T00:00:00Z",
      ownerThreadId: null,
      ...overrides
    });
  }

  function makeItem(overrides: Partial<WorkItemDto> = {}): WorkItemDto {
    return {
      id: "wi-1", workerId: "f-1", projectId: "p",
      title: "Auth migration",
      lastActivityAt: "2026-05-19T00:00:00Z",
      createdAt: "2026-05-19T00:00:00Z", updatedAt: "2026-05-19T00:00:00Z",
      failedAt: null, failedMessage: null, failedKind: null,
      ...overrides
    };
  }

  let view: Mounted;
  let container: HTMLElement;
  function render(node: ReactNode) {
    view = mount(node);
    container = view.host;
  }

  function noop() {}

  type SeedStep = { status: PlanStepStatus; title?: string; note?: string };

  /** A plan whose worker asks a question. */
  function seedAskingPlan(...steps: SeedStep[]) {
    seedPlanWith(["Split the cache into its own PR?"], steps);
  }

  function seedPlan(...steps: SeedStep[]) {
    seedPlanWith([], steps);
  }

  function seedPlanWith(openQuestions: string[], steps: SeedStep[]) {
    useWorkerPlansStore.setState({ plans: new Map([["f-1", {
      ...emptyPlan("f-1"),
      conclusion: "Waiting on upstream",
      openQuestions,
      steps: steps.map((st, i) => ({
        id: i + 1, title: st.title ?? `step ${i + 1}`, status: st.status, note: st.note ?? "n",
        createdAt: "2026-09-14T12:00:00.000Z", startedAt: null, blockedAt: null, completedAt: null, updatedAt: "2026-09-14T12:00:00.000Z"
      })),
      updatedAt: "2026-09-14T12:00:00.000Z"
    }]]) });
  }

  function renderRow(item: WorkItemDto, paneStatus: "running" | "idle" = "idle") {
    render(
      <MemoryRouter>
        <WorkerRow variant="top" projectSlug="p" worker={makeWorker()} item={item} paneStatus={paneStatus}
          onTogglePin={noop} onAck={noop} onPromote={noop} />
      </MemoryRouter>
    );
    const q = (slot: string) => container.querySelector(`[data-slot="${slot}"]`)?.textContent ?? null;
    return { state: q("worker-state"), progress: q("worker-progress"), line: q("worker-state-line") };
  }

  afterEach(() => {
    // Unmount before the plans and snapshot the row reads are reset under it.
    runCleanups();
    useWorkerPlansStore.setState({ plans: new Map() });
    useWakeActivityStore.setState({ activeByWorkerId: new Map() });
    useSnapshotStore.setState({ snapshot: null });
  });

  // The state word leads line two; a lead that only says it again goes
  // ("Failed 6/7 Failed: Model provider authentication failed.").
  test("line two never says its state word twice", () => {
    seedPlan({ status: "done" }, { status: "in_progress", title: "wire the reset" });
    const failure = { failedAt: "2026-10-09T03:59:00.000Z", failedMessage: "Model provider authentication failed." };
    expect(renderRow(makeItem({ ...failure, failedKind: "error" }))).toEqual({
      state: "Failed", progress: "1/2", line: "Failed1/2Model provider authentication failed."
    });
    view.unmount();
    expect(renderRow(makeItem({ ...failure, failedKind: "stopped" }))).toEqual({
      state: "Stopped", progress: "1/2", line: "Stopped1/2Model provider authentication failed."
    });
  });

  test("a worker's wake over SSE starts the row's motion, and its finish stops it", () => {
    seedPlan({ status: "in_progress" });
    useWakeActivityStore.setState({ activeByWorkerId: new Map() });
    onCleanup(() => useWakeActivityStore.setState({ activeByWorkerId: new Map() }));
    const source = new EventTarget() as EventSource;
    attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: noop, onReconnect: noop });
    const send = (type: string, data: unknown) => act(() => {
      source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
    });
    renderRow(makeItem({}));
    const live = () => container.querySelectorAll(".animate-live").length;
    expect(live()).toBe(0);
    const wake = { threadId: "t-1", wakeId: "w-1", scope: "worker", scopeId: "f-1" };
    send(SSE_EVENTS.agentWakeStarted, { ...wake, reason: "user", startedAt: "2026-09-14T12:00:00.000Z" });
    expect(live()).toBe(1);
    send(SSE_EVENTS.agentWakeFinished, { ...wake, status: "finished" });
    expect(live()).toBe(0);
  });

  test("clicking ☆ calls onTogglePin", () => {
    let pinCalls = 0;
    render(
      <MemoryRouter>
        <WorkerRow variant="top"
          projectSlug="p" worker={makeWorker()} item={makeItem()} paneStatus={null}
          onTogglePin={() => { pinCalls++; }} onAck={noop} onPromote={noop}
        />
      </MemoryRouter>
    );
    const btns = Array.from(container.getElementsByTagName("button"));
    const pinBtn = btns.find((b) => {
      const a = b.getAttribute("aria-label");
      return a === "Pin to top" || a === "Unpin";
    });
    expect(pinBtn).toBeDefined();
    act(() => { pinBtn!.click(); });
    expect(pinCalls).toBe(1);
  });

  test("clicking ack quick action calls onAck", () => {
    let n = 0;
    seedAskingPlan({ status: "in_progress" });
    render(
      <MemoryRouter>
        <WorkerRow variant="top"
          projectSlug="p" worker={makeWorker()} item={makeItem()} paneStatus={null}
          onTogglePin={noop} onAck={() => { n++; }} onPromote={noop}
        />
      </MemoryRouter>
    );
    const btns = Array.from(container.getElementsByTagName("button"));
    const ackBtn = btns.find((b) => (b.textContent ?? "").toLowerCase().includes("ack"));
    expect(ackBtn).toBeDefined();
    act(() => { ackBtn!.click(); });
    expect(n).toBe(1);
  });

  test("phone: Ack renders no pointer twin — the hover slot is empty of Ack", () => {
    onCleanup(fakePhoneWidth(390));
    seedAskingPlan({ status: "in_progress" });
    render(
      <MemoryRouter>
        <WorkerRow variant="top" projectSlug="p" worker={makeWorker()} item={makeItem()} paneStatus="idle" onAck={() => {}} />
      </MemoryRouter>
    );
    const row = container.querySelector('[data-slot="worker-row"]')!;
    const acks = Array.from(row.querySelectorAll("button")).filter((b) => b.textContent?.trim() === "Ack");
    expect(acks.length).toBe(1);
    expect(gateChain(acks[0]!, row).split(/\s+/)).not.toContain("md:group-hover:opacity-100");
  });

});

describe("WorkerRow, untracked variant", () => {
  function makeWorker(overrides: Partial<ProjectWorker> = {}): ProjectWorker {
    return clientWorker("f-1", {
      projectId: "p", name: "orphan-worker", tmuxWindowName: "orphan-window",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      ownerThreadId: null,
      ...overrides
    });
  }

  test("renders pane status dot when paneStatus provided", () => {
    const container = mount(
      <MemoryRouter>
        <WorkerRow variant="untracked" projectSlug="p" worker={makeWorker()} item={null} paneStatus="running" />
      </MemoryRouter>
    ).host;
    // assert some indicator of running via aria-label attribute
    const spans = container.getElementsByTagName("span");
    const dot = Array.from(spans).find((el) => el.getAttribute("aria-label") === "pane running");
    expect(dot).not.toBeUndefined();
  });

});

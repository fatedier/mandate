import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { AtSign } from "lucide-react";
import { ChatInput } from "@/routes/window/chat/ChatInput";
import { ComposerMention, type ComposerMentionTarget } from "@/routes/window/chat/composer-mention-target";
import { MentionDropdownMenuContent } from "@/routes/window/chat/composer-mention";
import { preventMentionTriggerFocus } from "@/routes/window/chat/composer-mention-focus";
import { useActiveComposerMentionTarget, usePageComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";
import { focusComposer, requestComposerMention, useComposerMentionRequests } from "@/routes/window/chat/composer-mention-request";
import { CoveredRouteContext } from "@/lib/covered-route";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { TaskActionsItems } from "@/routes/task-board/TaskActions";
import { PanelTabRow, type PanelTabItem } from "@/components/PanelTabRow";
import { CanvasView } from "@/routes/canvas/CanvasPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useTaskBoardStore } from "@/store/task-board";
import { useCanvasTitles, resetCanvasTitles } from "@/store/canvas-titles";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { useVoiceStore } from "@/store/voice";
import type { AgentChatScope } from "@/store/agent-chat";
import type { Mention } from "@shared/mentions";
import { managerThreadDto, taskDetailDto } from "../helpers/client-builders.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount, mountAsync, settle, settleRounds, settleUntil } from "../helpers/mount.js";
import { mockFetch } from "../helpers/fetch.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";

// A resource outside the conversation's own rows offers Mention in its menu.
// The target is the page's composer; a canvas on its own page goes back to
// the conversation it came from. The request is consumed once by ChatInput.

const CANVAS = { kind: "canvas", id: "cnv_report00001", label: "Weekend bake report" } as const;
const report = {
  id: CANVAS.id, title: CANVAS.label, kind: "report", html: "<p>ok</p>", contentRevision: 1,
  scope: "worker", scopeId: "wkr_1", projectId: "proj_1", projectName: "project-1", projectSlug: "md-project-1",
  workerId: "wkr_1", workerName: "Evict hook", workerSlug: "evicthook", threadId: "thread_1",
  createdAt: "2026-10-28T08:00:00.000Z", updatedAt: "2026-10-28T09:16:00.000Z"
};

function target(inserted: Mention[], excludeId: string | null = null): ComposerMentionTarget {
  return { insert: (mention) => { inserted.push(mention); }, excludeId };
}

afterEach(() => {
  runCleanups();
  resetTaskBoardStore();
  resetCanvasTitles();
  useComposerMentionRequests.setState({ byDraft: {}, available: {} });
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), archived: [] });
    usePersonalAgentStore.setState({ agent: null });
    useAgentPageUi.setState({ maximized: false, narrowView: "chat" });
    useWorkerPanelStore.setState({ maximized: null, sheet: "closed", narrowView: "chat" });
    useVoiceStore.setState({ voiceMode: false, connectionState: "idle" });
  });
  window.sessionStorage.removeItem("mandate.lastNonCanvasPath");
});

test("a task's menu puts Mention after Ask Juno and before Delete, and inserts that task", async () => {
  const task = taskDetailDto("tsk_a", { title: "Bake rye loaves" });
  const { entries: _entries, ...dto } = task;
  act(() => useTaskBoardStore.getState().replaceAll([dto]));
  const inserted: Mention[] = [];
  mount(
    <ComposerMention.Provider value={target(inserted)}>
      <DropdownMenu open>
        <DropdownMenuTrigger>Task actions</DropdownMenuTrigger>
        <DropdownMenuContent><TaskActionsItems task={task} agentName="Juno" now={Date.now()} onRename={() => {}} onAsk={() => {}} onDelete={() => {}} /></DropdownMenuContent>
      </DropdownMenu>
    </ComposerMention.Provider>
  );
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((i) => i.textContent)).toEqual(["Status", "Due", "Rename", "Ask Juno", "Mention", "Delete task"]);
  // Rename and Ask have no icon in this menu: an icon would set Mention's
  // words one icon's width to the right of theirs.
  expect(items.find((i) => i.textContent === "Mention")!.querySelector("svg") === null).toBe(true);
  await act(async () => { items.find((i) => i.textContent === "Mention")!.click(); });
  expect(inserted).toEqual([{ kind: "task", id: "tsk_a", label: "Bake rye loaves" }]);
});

const pointerDown = (el: Element) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
/** The open menu's rows by role: an item's words, or "—" for a separator. */
const openMenuRows = () => [...document.querySelectorAll<HTMLElement>('[role="menu"][data-state="open"] > [role="menuitem"], [role="menu"][data-state="open"] > [role="separator"]')]
  .map((el) => el.getAttribute("role") === "separator" ? "—" : el.textContent);
const openMenuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menu"][data-state="open"] [role="menuitem"], [role="menu"][data-state="open"] [role="menuitemradio"]')];

async function renderCanvas(inserted: Mention[] | null, presentation: "panel" | "page" = "panel") {
  mockFetch(() => Response.json({ canvas: report }));
  act(() => useCanvasTitles.setState({ titles: new Map([[CANVAS.id, { id: CANVAS.id, title: CANVAS.label, kind: "report" }]]) }));
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[presentation === "page" ? `/canvas/${CANVAS.id}` : "/threads/thr_a"]}>
      <PaneHeaderSlotsProvider>
        {presentation === "page" && <PaneHeader />}
        <ComposerMention.Provider value={inserted ? target(inserted) : null}>
          <CanvasView canvasId={CANVAS.id} presentation={presentation} />
        </ComposerMention.Provider>
      </PaneHeaderSlotsProvider>
      <Where />
    </MemoryRouter>
  );
  await settle();
  return host;
}

let pathname = "";
function Where() {
  pathname = useLocation().pathname + useLocation().search;
  return null;
}

test("a panel canvas's menu puts Mention after Refresh and before Close tab, and inserts that canvas", async () => {
  const inserted: Mention[] = [];
  const host = await renderCanvas(inserted);
  await act(async () => { pointerDown(host.querySelector('button[aria-label="Canvas menu"]')!); });
  const names = openMenuItems().map((i) => (i.getAttribute("aria-label") ?? i.textContent ?? "").trim());
  expect(names.slice(-4)).toEqual(["Refresh", "Mention", "Close tab", "Delete canvas…"]);
  // Every item here has an icon, so Mention keeps its @.
  expect(openMenuItems().find((i) => i.textContent === "Mention")!.querySelector("svg") === null).toBe(false);
  await act(async () => { openMenuItems().find((i) => i.textContent === "Mention")!.click(); });
  expect(inserted).toEqual([CANVAS]);
});

test("a standalone canvas Mention returns to the manager conversation and queues one insertion there", async () => {
  act(() => {
    usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Juno" } as never });
    useWorkerPanelStore.setState({ narrowView: "panel", sheet: "half", maximized: "panel" });
  });
  window.sessionStorage.setItem("mandate.lastNonCanvasPath", "/threads/thr_m?worker=wkr_1&tab=canvases");
  const host = await renderCanvas(null, "page");
  await act(async () => { pointerDown(host.querySelector('button[aria-label="Canvas menu"]')!); });
  await act(async () => { openMenuItems().find((i) => i.textContent === "Mention")!.click(); });
  expect(pathname).toBe("/threads/thr_m");
  expect(useComposerMentionRequests.getState().byDraft["manager:thr_m"]?.mention).toEqual(CANVAS);
  expect(useWorkerPanelStore.getState().narrowView).toBe("chat");
  expect(useWorkerPanelStore.getState().sheet).toBe("closed");
  expect(useWorkerPanelStore.getState().maximized).toBeNull();
});

function movableTab(id: string, label: string, data: Partial<PanelTabItem>): PanelTabItem {
  return { id, label, icon: <AtSign />, order: "tabs", ...data };
}

function renderTabs(inserted: Mention[], excludeId: string | null = null) {
  const tabs = [
    movableTab("thread:thr_db", "Read replica switch", { dataThreadTab: "thr_db" }),
    movableTab("canvas:cnv_pay", "Payment callback retries", { dataCanvasTab: "cnv_pay" }),
    movableTab("task:tsk_a", "Bake rye loaves", { dataTaskTab: "tsk_a" }),
    movableTab("reply:rtab_1", "Earlier reply", { dataReplyTab: "rtab_1" })
  ];
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map([["thr_db", managerThreadDto("thr_db", { title: "Read replica switch" })]]), archived: [] });
    useCanvasTitles.setState({ titles: new Map([["cnv_pay", { id: "cnv_pay", title: "Payment callback retries", kind: "report" }]]) });
    const { entries: _entries, ...dto } = taskDetailDto("tsk_a", { title: "Bake rye loaves" });
    useTaskBoardStore.getState().replaceAll([dto]);
  });
  return mount(
    <ComposerMention.Provider value={target(inserted, excludeId)}>
      <PanelTabRow first={{ label: "Page" }} tabs={tabs} active="first" onSelect={() => {}} tools={null} ariaLabel="Page tabs" onReorder={() => {}} moveMenu />
    </ComposerMention.Provider>
  );
}

const tabNamed = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === name)!;
function radixAnchors() {
  const globals = globalThis as { DOMRect?: unknown };
  if (!globals.DOMRect) {
    globals.DOMRect = (window as unknown as { DOMRect: unknown }).DOMRect;
    onCleanup(() => { delete globals.DOMRect; });
  }
}
async function rightClick(tab: HTMLElement) {
  radixAnchors();
  await act(async () => { tab.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
}
async function closeMenu() {
  await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settleUntil(() => document.querySelector('[role="menu"]') === null, "the menu closed");
  await settleRounds(3);
}

test("thread, canvas and task tabs offer Mention after Move right; a reply tab does not", async () => {
  const inserted: Mention[] = [];
  const { host } = renderTabs(inserted);
  for (const [name, mention] of [
    ["Read replica switch", { kind: "thread", id: "thr_db", label: "Read replica switch" }],
    ["Payment callback retries", { kind: "canvas", id: "cnv_pay", label: "Payment callback retries" }],
    ["Bake rye loaves", { kind: "task", id: "tsk_a", label: "Bake rye loaves" }]
  ] as const) {
    await rightClick(tabNamed(host, name));
    await settleUntil(() => openMenuItems().length === 3, `the menu of ${name}`);
    // Moving is one group; Mention, another kind of action, is its own.
    expect(openMenuRows()).toEqual(["Move left", "Move right", "—", "Mention"]);
    await act(async () => { openMenuItems().find((i) => i.textContent === "Mention")!.click(); });
    expect(inserted.at(-1)).toEqual(mention);
    await closeMenu();
  }
  await rightClick(tabNamed(host, "Earlier reply"));
  await settleUntil(() => openMenuItems().length === 2, "the reply tab's menu");
  expect(openMenuRows()).toEqual(["Move left", "Move right"]);
  await closeMenu();
});

test("the conversation's own thread tab does not offer to mention itself", async () => {
  const { host } = renderTabs([], "thr_db");
  await rightClick(tabNamed(host, "Read replica switch"));
  await settleUntil(() => openMenuItems().length === 2, "the current thread tab's menu");
  // No separator is left above a Mention that is not there.
  expect(openMenuRows()).toEqual(["Move left", "Move right"]);
});

test("a mention requested before its composer mounts is inserted once and sent as that resource", async () => {
  requestComposerMention("manager:thr_general", CANVAS);
  const sent: Array<{ content: string; mentions: Mention[] }> = [];
  const node = (scope: AgentChatScope) => (
    <ChatInput
      scope={scope}
      onSend={(content, _attachments, mentions) => { sent.push({ content, mentions: mentions ?? [] }); }}
      mentions={{ excludeId: null }}
      commands={[]}
      commandState="idle"
      onCommand={async () => true}
    />
  );
  const general: AgentChatScope = { type: "manager", threadId: "thr_general" };
  const other: AgentChatScope = { type: "manager", threadId: "thr_other" };
  const { host, rerender } = await mountAsync(node(general));
  const textarea = () => host.querySelector("textarea")!;
  await settleUntil(() => textarea().value === `@${CANVAS.label} `, "the requested mention");
  rerender(node(other));
  await settle();
  expect(textarea().value).toBe("");
  rerender(node(general));
  await settle();
  expect(textarea().value).toBe(`@${CANVAS.label} `);
  expect(useComposerMentionRequests.getState().byDraft["manager:thr_general"]).toBeUndefined();
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(); });
  expect(sent).toEqual([{ content: `@${CANVAS.label}`, mentions: [CANVAS] }]);
});

test("after a dropdown closes, focus is in the composer after the inserted mention", async () => {
  const task = taskDetailDto("tsk_focus", { title: "Focus the composer" });
  const { entries: _entries, ...dto } = task;
  act(() => useTaskBoardStore.getState().replaceAll([dto]));
  const scope: AgentChatScope = { type: "manager", threadId: "thr_focus" };
  const { host } = await mountAsync(
    <ComposerMention.Provider value={{ excludeId: null, insert: (mention) => requestComposerMention("manager:thr_focus", mention) }}>
      <ChatInput scope={scope} onSend={() => {}} mentions={{ excludeId: null }} commands={[]} commandState="idle" onCommand={async () => true} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild><button aria-label="Task actions">Task actions</button></DropdownMenuTrigger>
        <MentionDropdownMenuContent><TaskActionsItems task={task} agentName="Juno" now={Date.now()} onRename={() => {}} onAsk={() => {}} onDelete={() => {}} /></MentionDropdownMenuContent>
      </DropdownMenu>
    </ComposerMention.Provider>
  );
  await act(async () => {
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Task actions"]')!;
    trigger.focus();
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await settleUntil(() => openMenuItems().length > 0, "the keyboard-opened menu");
  await act(async () => {
    const item = openMenuItems().find((i) => i.textContent === "Mention")!;
    item.focus();
    item.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  const textarea = host.querySelector("textarea")!;
  await settleUntil(() => textarea.value === "@Focus the composer ", "the mention written");
  await settleUntil(() => document.activeElement === textarea, "focus after the menu closed");
  expect(textarea.selectionStart).toBe("@Focus the composer ".length);
});

test("a panel with no composer target does not borrow the standalone return path", async () => {
  act(() => usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Juno" } as never }));
  window.sessionStorage.setItem("mandate.lastNonCanvasPath", "/threads/thr_m");
  const host = await renderCanvas(null, "panel");
  await act(async () => { pointerDown(host.querySelector('button[aria-label="Canvas menu"]')!); });
  expect(openMenuItems().some((i) => i.textContent === "Mention")).toBe(false);
});

test("a standalone canvas returned to an archived, read-only thread offers no Mention", async () => {
  act(() => {
    usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Juno" } as never });
    useManagerThreadsStore.setState({ threads: new Map(), archived: [{ id: "thr_m", title: "Old", archivedAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", workers: 0, canvases: 1, labels: [], projects: [] }] });
  });
  window.sessionStorage.setItem("mandate.lastNonCanvasPath", "/threads/thr_m");
  const host = await renderCanvas(null, "page");
  await act(async () => { pointerDown(host.querySelector('button[aria-label="Canvas menu"]')!); });
  expect(openMenuItems().some((i) => i.textContent === "Mention")).toBe(false);
});

function AvailabilityProbe() {
  const target = usePageComposerMentionTarget({ type: "manager", threadId: "thr_probe" }, "thr_probe");
  if (!target) return null;
  return <button onClick={() => target.insert(CANVAS)}>Mention</button>;
}

test("a page target exists only while its conversation says the composer is available", async () => {
  const { host } = await mountAsync(<AvailabilityProbe />);
  expect(host.querySelectorAll("button")).toHaveLength(0);
  act(() => useComposerMentionRequests.getState().setAvailable("manager:thr_probe", true));
  await settleUntil(() => host.querySelector("button") !== null, "the available page target");
  await act(async () => { host.querySelector("button")!.click(); });
  expect(useComposerMentionRequests.getState().byDraft["manager:thr_probe"]?.mention).toEqual(CANVAS);
  act(() => useComposerMentionRequests.getState().setAvailable("manager:thr_probe", false));
  await settleUntil(() => host.querySelector("button") === null, "the unavailable page target");
});

test("an unnamed Juno is not a standalone canvas's personal fallback", async () => {
  act(() => usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: false, name: null } as never }));
  window.sessionStorage.setItem("mandate.lastNonCanvasPath", "/projects");
  const host = await renderCanvas(null, "page");
  await act(async () => { pointerDown(host.querySelector('button[aria-label="Canvas menu"]')!); });
  expect(openMenuItems().some((i) => i.textContent === "Mention")).toBe(false);
});

test("a Mention close prevents focus returning to the trigger; another close keeps the default", () => {
  const chosen = { current: true };
  let prevented = 0;
  preventMentionTriggerFocus(chosen, { preventDefault: () => { prevented += 1; } });
  expect([prevented, chosen.current]).toEqual([1, false]);
  preventMentionTriggerFocus(chosen, { preventDefault: () => { prevented += 1; } });
  expect(prevented).toBe(1);
});

test("a standalone canvas does not fall back to Juno while voice owns its composer", async () => {
  act(() => {
    usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Juno" } as never });
    useVoiceStore.setState({ voiceMode: true, connectionState: "listening" });
  });
  window.sessionStorage.setItem("mandate.lastNonCanvasPath", "/projects");
  const host = await renderCanvas(null, "page");
  await act(async () => { pointerDown(host.querySelector('button[aria-label="Canvas menu"]')!); });
  expect(openMenuItems().some((i) => i.textContent === "Mention")).toBe(false);
});

test("a standalone canvas does not return to a composer retained as unavailable by message selection", async () => {
  act(() => {
    usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Juno" } as never });
    useComposerMentionRequests.setState({ byDraft: {}, available: { "personal:thr_personal": false } });
  });
  window.sessionStorage.setItem("mandate.lastNonCanvasPath", "/agent");
  const host = await renderCanvas(null, "page");
  await act(async () => { pointerDown(host.querySelector('button[aria-label="Canvas menu"]')!); });
  expect(openMenuItems().some((i) => i.textContent === "Mention")).toBe(false);
});

function ActiveTargetProbe({ onInsert }: { onInsert?: (draftKey: string) => void }) {
  const activeTarget = useActiveComposerMentionTarget(onInsert);
  if (!activeTarget) return null;
  return (
    <button
      data-exclude={activeTarget.excludeId ?? ""}
      onClick={() => activeTarget.insert({ kind: "thread", id: "thr_other", label: "Other thread" })}
    >
      Mention
    </button>
  );
}

test("the sidebar composer target tracks only the current page's available conversation composer", async () => {
  const insertedDrafts: string[] = [];
  act(() => {
    usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Juno" } as never });
    useAgentPageUi.setState({ maximized: true, narrowView: "side" });
    useWorkerPanelStore.setState({ maximized: "panel", narrowView: "panel", sheet: "half" });
    useComposerMentionRequests.setState({
      byDraft: {},
      available: {
        "personal:thr_personal": true,
        "manager:thr_m": true,
        "side_chat:sc_1": true
      }
    });
  });

  // 1) /agent targets the personal agent composer and restores it from maximized/panel view.
  const agent = await mountAsync(
    <MemoryRouter initialEntries={["/agent"]}>
      <ActiveTargetProbe onInsert={(k) => insertedDrafts.push(k)} />
    </MemoryRouter>
  );
  const agentBtn = agent.host.querySelector("button")!;
  expect(agentBtn.getAttribute("data-exclude")).toBe("");
  await act(async () => { agentBtn.click(); });
  expect(useComposerMentionRequests.getState().byDraft["personal:thr_personal"]?.mention).toEqual({ kind: "thread", id: "thr_other", label: "Other thread" });
  expect([useAgentPageUi.getState().maximized, useAgentPageUi.getState().narrowView, insertedDrafts]).toEqual([false, "chat", ["personal:thr_personal"]]);

  // 2) /threads/thr_m excludes thr_m itself and restores manager chat view.
  const manager = await mountAsync(
    <MemoryRouter initialEntries={["/threads/thr_m"]}>
      <ActiveTargetProbe onInsert={(k) => insertedDrafts.push(k)} />
    </MemoryRouter>
  );
  const managerBtn = manager.host.querySelector("button")!;
  expect(managerBtn.getAttribute("data-exclude")).toBe("thr_m");
  await act(async () => { managerBtn.click(); });
  expect(useComposerMentionRequests.getState().byDraft["manager:thr_m"]?.mention).toEqual({ kind: "thread", id: "thr_other", label: "Other thread" });
  expect([useWorkerPanelStore.getState().maximized, useWorkerPanelStore.getState().narrowView, useWorkerPanelStore.getState().sheet]).toEqual([null, "chat", "closed"]);

  // 3) /agent/side-chats/sc_1 targets the side chat composer.
  const side = await mountAsync(
    <MemoryRouter initialEntries={["/agent/side-chats/sc_1"]}>
      <ActiveTargetProbe onInsert={(k) => insertedDrafts.push(k)} />
    </MemoryRouter>
  );
  expect(side.host.querySelector("button")!.getAttribute("data-exclude")).toBe("");
  await act(async () => { side.host.querySelector("button")!.click(); });
  expect(useComposerMentionRequests.getState().byDraft["side_chat:sc_1"]?.mention).toEqual({ kind: "thread", id: "thr_other", label: "Other thread" });

  // 4) Non-conversation pages, covered routes, and unavailable composers offer no target.
  const tasks = await mountAsync(<MemoryRouter initialEntries={["/tasks"]}><ActiveTargetProbe /></MemoryRouter>);
  expect(tasks.host.querySelector("button") === null).toBe(true);
  const covered = await mountAsync(
    <MemoryRouter initialEntries={["/agent"]}>
      <CoveredRouteContext.Provider value={true}>
        <ActiveTargetProbe />
      </CoveredRouteContext.Provider>
    </MemoryRouter>
  );
  expect(covered.host.querySelector("button") === null).toBe(true);
  act(() => useComposerMentionRequests.getState().setAvailable("personal:thr_personal", false));
  await settleUntil(() => agent.host.querySelector("button") === null, "target hides when personal composer becomes unavailable");
});

test("focusComposer focuses the mounted ChatInput registered for that draft", async () => {
  const { host } = await mountAsync(
    <MemoryRouter>
      <ChatInput draftKey="manager:thr_drawer_focus" onSend={async () => true} mentions={{ excludeId: "thr_drawer_focus" }} />
    </MemoryRouter>
  );
  const textarea = host.querySelector("textarea")!;
  expect(document.activeElement === textarea).toBe(false);
  act(() => focusComposer("manager:thr_drawer_focus"));
  expect(document.activeElement === textarea).toBe(true);
});

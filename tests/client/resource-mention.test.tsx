import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { ChatInput } from "@/routes/window/chat/ChatInput";
import { ComposerMention, type ComposerMentionTarget } from "@/routes/window/chat/composer-mention-target";
import { usePageComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";
import { focusComposer, requestComposerMention, useComposerMentionRequests } from "@/routes/window/chat/composer-mention-request";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { CanvasView } from "@/routes/canvas/CanvasPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useCanvasTitles, resetCanvasTitles } from "@/store/canvas-titles";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { useVoiceStore } from "@/store/voice";
import type { AgentChatScope } from "@/store/agent-chat";
import type { Mention } from "@shared/mentions";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";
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

const pointerDown = (el: Element) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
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

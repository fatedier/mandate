import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { MarkdownView } from "@/components/MarkdownView";
import { useTaskBoardStore } from "@/store/task-board";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";
import { taskDto } from "../helpers/client-builders.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";

// A task named in the agent's reply: a chip that follows the task.

afterEach(() => {
  runCleanups();
  resetTaskBoardStore();
  useAgentPageUi.setState({ tabs: [], active: "page" });
  useWorkerPanelStore.setState({ byThread: {} });
});

const A = "tsk_aaaaaaaaaaa";
let at = "";
function Where() {
  const location = useLocation();
  at = `${location.pathname}${location.search}`;
  return null;
}

function render(text: string, path = "/threads/thr_1") {
  return mount(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route path="*" element={<><MarkdownView text={text} /><Where /></>} /></Routes>
    </MemoryRouter>
  ).host;
}
const chips = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('[data-slot="task-chip"]')];

test("a task chip pressed outside a thread opens the task in the agent's panel", async () => {
  act(() => { useTaskBoardStore.getState().replaceAll([taskDto(A, { title: "Prices from one source" })]); });
  const host = render(`See /tasks/${A}.`, "/projects");
  await act(async () => { chips(host)[0]!.click(); });
  expect(at).toBe(`/agent?task=${A}`);
});

test("a link to a task the board does not have keeps its words", () => {
  act(() => { useTaskBoardStore.getState().replaceAll([]); });
  const host = render(`See [the old one](/tasks/${A}).`);
  expect(chips(host)[0]!.querySelector('[data-slot="task-chip-title"]')?.textContent).toBe("the old one");
});

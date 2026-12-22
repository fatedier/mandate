import { afterEach, expect, test } from "bun:test";
import { act, lazy } from "react";
import { ToolRun } from "@/routes/window/chat/ToolRun";
import { ToolCallDetailsRendererContext } from "@/routes/window/chat/tool-call-details-context";
import type { ToolRunRow } from "@/routes/window/chat/tool-run-summary";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount as mountTree, settleUntil, type Mounted } from "../helpers/mount.js";
let view: Mounted | null = null;
afterEach(() => {
  runCleanups();
  // The phone's sheet portals into document.body, outside `host`.
  document.body.innerHTML = "";
});

function mount(rows: ToolRunRow[]) {
  view = mountTree(<ToolRun rows={rows} />);
  return view.host;
}

const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });

const START = "2026-08-02T10:04:00.000Z";
const bash = (id: string, args: Record<string, unknown>, extra: Partial<ToolRunRow> = {}): ToolRunRow => ({
  call: { toolCallId: id, toolName: "bash", args },
  result: { result: `${id} output`, createdAt: "2026-08-02T10:04:00.300Z" },
  isRunning: false,
  startedAt: START,
  ...extra
});

const TESTS = bash("c1", { command: "bun test tests/chat-input.test.tsx", description: "Run the composer tests" });
const GREP = bash("c2", { command: "grep -rn Enter src/client" });

function makeDelayedDetails() {
  let release!: () => void;
  const Delayed = lazy(
    () =>
      new Promise<{ default: (props: { row: ToolRunRow; className?: string }) => React.JSX.Element }>((resolve) => {
        release = () =>
          resolve({
            default: ({ row, className }) => (
              <div data-slot="tool-details" className={className}>{row.call.toolCallId}</div>
            )
          });
      })
  );
  return { Delayed, release: () => release() };
}

test("opening a single-call run re-triggers reveal once delayed ToolCallDetails mounts, unless the user scrolled away", async () => {
  const { RevealExpandedContext } = await import("@/routes/window/chat/useTranscriptViewport");
  const { Delayed, release } = makeDelayedDetails();
  const revealed: HTMLElement[] = [];
  const { host } = mountTree(
    <ToolCallDetailsRendererContext.Provider value={(props) => <Delayed {...props} />}>
      <RevealExpandedContext.Provider value={(el) => revealed.push(el)}>
        <ToolRun rows={[TESTS]} />
      </RevealExpandedContext.Provider>
    </ToolCallDetailsRendererContext.Provider>
  );
  click(host.querySelector('[data-slot="tool-run-line"]'));
  expect(revealed).toHaveLength(1);
  expect(host.querySelector('[data-slot="tool-details"]') === null).toBe(true);

  act(() => { release(); });
  await settleUntil(() => host.querySelector('[data-slot="tool-details"]') !== null, "delayed tool details mounted");
  expect(revealed).toHaveLength(2);
  expect(revealed.every((el) => el === host.querySelector('[data-slot="tool-run"]'))).toBe(true);

  // If the reader wheels away before the lazy chunk resolves, mounting does not yank them back.
  const second = makeDelayedDetails();
  const revealedCancelled: HTMLElement[] = [];
  const mounted2 = mountTree(
    <ToolCallDetailsRendererContext.Provider value={(props) => <second.Delayed {...props} />}>
      <RevealExpandedContext.Provider value={(el) => revealedCancelled.push(el)}>
        <ToolRun rows={[TESTS]} />
      </RevealExpandedContext.Provider>
    </ToolCallDetailsRendererContext.Provider>
  );
  click(mounted2.host.querySelector('[data-slot="tool-run-line"]'));
  expect(revealedCancelled).toHaveLength(1);
  act(() => {
    window.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    second.release();
  });
  await settleUntil(() => mounted2.host.querySelector('[data-slot="tool-details"]') !== null, "cancelled delayed details mounted");
  expect(revealedCancelled).toHaveLength(1);
});

test("on a phone Esc in a run of one call closes the sheet: there is no list to go back to", async () => {
  onCleanup(fakePhoneWidth(390));
  const el = mount([bash("c1", { command: "bun test" }, { result: { error: "exit 1", isError: true, createdAt: START } })]);
  click(el.querySelector('[data-slot="tool-run-line"]'));
  await settleUntil(() => document.querySelector('[role="dialog"] [data-slot="tool-details"]') !== null, "single-call tool sheet mounted");
  expect(document.querySelector('[role="dialog"] [data-slot="tool-details"]')).not.toBeNull();
  act(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(document.querySelector('[role="dialog"]:not([data-state="closed"])') === null).toBe(true);
});

const FAILED_TESTS = bash("c9", { command: "bun test" }, { result: { error: "exit 1", isError: true, createdAt: START } });
// ── the calls of an opened run ──────────

const READ: ToolRunRow = {
  call: { toolCallId: "r1", toolName: "read", args: { path: "src/client/app.ts" } },
  result: { result: "1\timport x", createdAt: "2026-08-02T10:04:00.300Z" },
  isRunning: false,
  startedAt: START
};
const FAILED = bash("c3", { command: "false", description: "Fail on purpose" }, {
  result: { result: "boom", isError: true, createdAt: "2026-08-02T10:04:00.300Z" }
});
const RUNNING = bash("c4", { command: "sleep 9", description: "Wait for the build" }, { result: null, isRunning: true });

const marks = (root: ParentNode) =>
  [...root.querySelectorAll('[data-slot="call-status"]')].map((mark) => [mark.getAttribute("data-status"), mark.getAttribute("data-kind")]);

test("an opened run distinguishes successful, failed and running calls by kind", () => {
  const el = mount([READ, TESTS, FAILED, RUNNING]);
  click(el.querySelector('[data-slot="tool-run-line"]'));
  expect(marks(el)).toEqual([["ok", "file"], ["ok", "terminal"], ["error", "terminal"], ["running", "terminal"]]);
});

// The images a run's reads returned show under its line, folded or not:
// thumbnails like an attached image's, four at most, each opening its
// original. An old view_image call's image shows the same way.
const shot = (n: number, extra: Partial<ToolRunRow> = {}): ToolRunRow => ({
  call: { toolCallId: `v${n}`, toolName: "read", args: { path: `/repo/shots/shot-${n}.png` } },
  result: {
    result: { type: "view_image_result", message: `Viewed image: shot-${n}.png`, image: { type: "image", id: `img-${n}`, name: `shot-${n}.png`, displayPath: `shots/shot-${n}.png`, mediaType: "image/png", data: "", sizeBytes: 2_000_000, url: `/api/agents/messages/msg_${n}/images/img-${n}` } },
    createdAt: "2026-08-02T10:04:00.300Z"
  },
  isRunning: false,
  startedAt: START,
  ...extra
});

test("an old view_image call's image shows under its line too", () => {
  const old = shot(1, { call: { toolCallId: "v1", toolName: "view_image", args: { path: "shot-1.png" } } });
  const strip = mount([TESTS, old]).querySelector('[data-slot="image-tiles"] img');
  expect(strip?.getAttribute("src")).toBe("/api/agents/messages/msg_1/images/img-1?size=thumb");
});

test("switching an expanded run from failures only to all calls triggers reveal again", async () => {
  const { RevealExpandedContext } = await import("@/routes/window/chat/useTranscriptViewport");
  const revealed: HTMLElement[] = [];
  const { host } = mountTree(
    <RevealExpandedContext.Provider value={(el) => revealed.push(el)}>
      <ToolRun rows={[READ, GREP, FAILED_TESTS]} />
    </RevealExpandedContext.Provider>
  );
  const failedBtn = host.querySelector<HTMLButtonElement>('[data-slot="tool-run-failed"]')!;
  const lineBtn = host.querySelector<HTMLButtonElement>('[data-slot="tool-run-line"]')!;

  click(failedBtn);
  expect(revealed).toHaveLength(1);
  // Switching from failed-only to the full call list expands the displayed rows and reveals again.
  click(lineBtn);
  expect(revealed).toHaveLength(2);
  // Collapsing does not re-trigger reveal.
  click(lineBtn);
  expect(revealed).toHaveLength(2);
});

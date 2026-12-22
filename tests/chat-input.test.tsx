import { expect, test } from "bun:test";
import { act } from "react";
import { ChatInput } from "../src/client/routes/window/chat/ChatInput.js";
import { onCleanup } from "./helpers/cleanup.js";
import { mount as mountTree, mountAsync, typeInto } from "./helpers/mount.js";

test("ChatInput: busy send and queued tray remain interactive without working copy", async () => {
  const sent: string[] = [];
  const removed: string[] = [];
  const originalGetComputedStyle = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = originalGetComputedStyle; });
  globalThis.getComputedStyle = (() => ({
    lineHeight: "20px"
  })) as unknown as typeof globalThis.getComputedStyle;

  const { host: container, rerender } = await mountAsync(
    <ChatInput busyHint onCancel={() => {}} onSend={(content) => sent.push(content)} />
  );
  expect(container.textContent).not.toContain("Agent is working");
  expect(container.querySelector('button[aria-label="Stop agent"]') !== null).toBe(true);

  const textarea = container.getElementsByTagName("textarea")[0]!;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(textarea),
      "value"
    )?.set;
    setValue?.call(textarea, "guide the next step");
    textarea.dispatchEvent(new window.InputEvent("input", {
      bubbles: true,
      inputType: "insertText",
      data: "guide the next step"
    }));
  });

  const sendButton = container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
  expect(sendButton.disabled).toBe(false);
  expect(container.querySelector('button[aria-label="Stop agent"]') === null).toBe(true);
  await act(async () => {
    sendButton.click();
  });
  expect(sent).toStrictEqual(["guide the next step"]);

  rerender(
    <ChatInput
      busyHint
      onSend={() => {}}
      queuedMessages={[
        {
          localId: "local-queued",
          content: "queued hello",
          status: "queued",
          createdAt: "2026-08-01T00:00:00.000Z"
        },
        {
          localId: "local-queued-2",
          content: "queued again",
          status: "queued",
          createdAt: "2026-08-01T00:00:01.000Z"
        }
      ]}
      onDeleteQueuedMessage={(localId) => removed.push(localId)}
    />
  );
  expect(container.querySelector(".label-micro")?.textContent).toBe("Queued2");
  expect(container.textContent).toContain("queued hello");
  expect(container.textContent).toContain("queued again");
  expect(container.textContent).not.toContain("Agent is working");

  const removeButton = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Remove queued message"]'
  )!;
  await act(async () => {
    removeButton.click();
  });
  expect(removed).toStrictEqual(["local-queued"]);
});

/** Runs with `query` the one media query the window matches; null leaves the
 *  window as it is (a mouse and keyboard, 1024px wide). */
async function withMedia(query: string | null, run: () => Promise<void>) {
  if (query === null) return run();
  const realMatchMedia = window.matchMedia;
  window.matchMedia = ((asked: string) => ({
    media: asked,
    matches: asked === query,
    addEventListener() {},
    removeEventListener() {}
  })) as unknown as typeof window.matchMedia;
  try {
    await run();
  } finally {
    window.matchMedia = realMatchMedia;
  }
}

function pressEnter(textarea: HTMLTextAreaElement): KeyboardEvent {
  const event = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  act(() => { textarea.dispatchEvent(event); });
  return event;
}

function mountSending() {
  const sent: string[] = [];
  const originalGetComputedStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const view = mountTree(
    <ChatInput onSend={(content) => sent.push(content)} scope={{ type: "manager", threadId: "thr_m" }} />
  );
  return {
    sent,
    container: view.host,
    textarea: view.host.querySelector("textarea")!,
    unmount: () => {
      view.unmount();
      globalThis.getComputedStyle = originalGetComputedStyle;
    }
  };
}

// What Enter does, by the input device the window reports: on a touch screen
// it is left to the textarea, which inserts the line break; with a mouse and
// keyboard it sends, however narrow the window.
const enterRows: Array<{ name: string; media: string | null; sends: boolean }> = [
  { name: "ChatInput: on a touch screen Enter is a new line, not a send", media: "(pointer: coarse)", sends: false },
  { name: "ChatInput: with a mouse and keyboard Enter still sends", media: null, sends: true },
  { name: "ChatInput: a narrow window with a mouse and keyboard still sends on Enter", media: "(max-width: 767px)", sends: true }
];

test.each(enterRows)("$name", async ({ media, sends }) => {
  await withMedia(media, async () => {
    const view = mountSending();
    await typeInto(view.textarea, "hello");
    const enter = pressEnter(view.textarea);
    expect(view.sent).toStrictEqual(sends ? ["hello"] : []);
    expect(enter.defaultPrevented).toBe(sends);
    view.unmount();
  });
});

test("ChatInput queued strip shows Side chat badge without cancel button for non-cancellable side-chat sends, while keeping cancel for ordinary queued items", () => {
  const deleted: string[] = [];
  const originalGetComputedStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const view = mountTree(
    <ChatInput
      onSend={() => {}}
      scope={{ type: "personal", threadId: "thr_p" }}
      onDeleteQueuedMessage={(id) => deleted.push(id)}
      queuedMessages={[
        {
          localId: "side-chat-thr_s1",
          content: "Check IAM inheritance",
          status: "queued",
          createdAt: "2026-12-21T09:14:07.000Z",
          sideChat: true,
          cancellable: false
        },
        {
          localId: "req-2",
          content: "Ordinary follow-up",
          status: "queued",
          createdAt: "2026-12-21T09:14:08.000Z",
          cancellable: true
        }
      ]}
    />
  );
  try {
    expect(view.host.querySelector('[data-slot="queued-side-chat-badge"]')?.textContent).toBe("Side chat");
    const rows = [...view.host.querySelectorAll('[data-slot="queued-message"]')];
    expect(rows.map((el) => el.textContent)).toEqual([
      "Side chatCheck IAM inheritance",
      "Ordinary follow-up"
    ]);
    const removeButtons = [...view.host.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove queued message"]')];
    expect(removeButtons).toHaveLength(1);
    act(() => { removeButtons[0]!.click(); });
    expect(deleted).toEqual(["req-2"]);
  } finally {
    view.unmount();
    globalThis.getComputedStyle = originalGetComputedStyle;
  }
});

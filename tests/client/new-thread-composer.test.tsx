import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { NewThreadComposer } from "@/routes/threads/NewThreadComposer";
import { NEW_THREAD_DRAFT_KEY } from "@/store/new-thread-dialog";
import { forgetDraft } from "@/routes/window/chat/composer-hooks";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";
afterEach(() => {
  runCleanups();
  forgetDraft(NEW_THREAD_DRAFT_KEY);
  useManagerThreadsStore.setState(useManagerThreadsStore.getInitialState(), true);
});

/** The composer with "Plan the release" typed, and the first messages it sends. */
async function composer() {
  const sent: string[] = [];
  useManagerThreadsStore.setState({
    create: async ({ content }: { content: string }) => {
      sent.push(content);
      return { id: "thread_1" } as Awaited<ReturnType<ReturnType<typeof useManagerThreadsStore.getState>["create"]>>;
    }
  });
  const { host } = await mountAsync(<MemoryRouter><NewThreadComposer /></MemoryRouter>);
  const textarea = host.querySelector("textarea")!;
  await typeInto(textarea, "Plan the release");
  const press = (init: KeyboardEventInit) => act(async () => {
    textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
  });
  return { textarea, sent, press };
}

test("Enter sends the first message", async () => {
  const { sent, press } = await composer();
  await press({});
  await settle();
  expect(sent).toStrictEqual(["Plan the release"]);
});

// One composer: Home's is the thread's own — the same card,
// send button and hint — and its first message can carry images, which the
// server already took.
const dom = window as unknown as { File: typeof File; FileReader: typeof FileReader; Event: typeof Event };

async function composerWith(create: (input: { content?: string; attachments?: unknown[] }) => Promise<{ id: string }>) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
  Object.defineProperty(globalThis, "FileReader", { value: dom.FileReader, configurable: true, writable: true });
  onCleanup(() => {
    if (before) Object.defineProperty(globalThis, "FileReader", before);
    else delete (globalThis as { FileReader?: unknown }).FileReader;
  });
  useManagerThreadsStore.setState({ create: create as never });
  const { host } = await mountAsync(<MemoryRouter><NewThreadComposer /></MemoryRouter>);
  const textarea = host.querySelector("textarea")!;
  const type = (text: string) => typeInto(textarea, text);
  const start = () => act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Start thread"]')!.click(); });
  return { host, textarea, type, start };
}

test("an image still being read is part of the message: neither Send nor Enter starts the thread before it lands", async () => {
  const calls: Array<{ content?: string; attachments?: unknown[] }> = [];
  const { host, textarea, type, start } = await composerWith(async (input) => { calls.push(input); return { id: "thread_1" }; });
  // Reads finish only when released, as a large image's would, later.
  const held: Array<() => void> = [];
  Object.defineProperty(globalThis, "FileReader", {
    value: class extends dom.FileReader { override readAsDataURL(blob: Blob) { held.push(() => super.readAsDataURL(blob)); } },
    configurable: true,
    writable: true
  });
  await type("What is wrong here?");
  const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(file, "files", { value: [new dom.File([new Uint8Array([137, 80, 78, 71])], "screen.png", { type: "image/png" })], configurable: true });
  await act(async () => { file.dispatchEvent(new dom.Event("change", { bubbles: true })); });
  expect(held).toHaveLength(1);
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Start thread"]')!.disabled).toBe(true);
  await act(async () => { textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle();
  expect(calls).toHaveLength(0);
  await act(async () => { held[0]!(); });
  await settleUntil(() => host.querySelectorAll("img").length === 1, "the thumbnail");
  await start();
  await settle();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ content: "What is wrong here?", attachments: [{ name: "screen.png" }] });
});

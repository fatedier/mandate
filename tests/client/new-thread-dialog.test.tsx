import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { Sidebar } from "@/shell/Sidebar";
import { MobileNav } from "@/shell/MobileNav";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { ThreadsListPage } from "@/routes/threads/ThreadsListPage";
import { NewThreadDialog } from "@/routes/threads/NewThreadDialog";
import { NEW_THREAD_DRAFT_KEY, useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { forgetDraft } from "@/routes/window/chat/composer-hooks";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";

let currentPath = "";
function Spy() {
  currentPath = useLocation().pathname;
  return null;
}

afterEach(() => {
  runCleanups();
  forgetDraft(NEW_THREAD_DRAFT_KEY);
  useNewThreadDialogStore.setState({ open: false, openSeq: 0, creating: false, returnFocusTo: null });
  useManagerThreadsStore.setState(useManagerThreadsStore.getInitialState(), true);
  currentPath = "";
});

test("clicking + beside Threads opens NewThreadDialog, keeps draft across close/reopen, and navigates on submit", async () => {
  const sent: string[] = [];
  useManagerThreadsStore.setState({
    loaded: true,
    archivedLoaded: true,
    create: async ({ content }: { content?: string }) => {
      sent.push(content ?? "");
      return { id: "thr_new" } as Awaited<ReturnType<ReturnType<typeof useManagerThreadsStore.getState>["create"]>>;
    }
  });

  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/agent"]}>
      <Spy />
      <Sidebar />
      <NewThreadDialog />
      <Routes>
        <Route path="/agent" element={<div>Agent</div>} />
        <Route path="/threads/:threadId" element={<div>Thread</div>} />
      </Routes>
    </MemoryRouter>
  );

  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(true);
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-slot="new-thread-trigger"]')!.click();
  });
  await settle();
  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(false);

  const textarea = () => document.querySelector<HTMLTextAreaElement>("#new-thread-composer")!;
  await typeInto(textarea(), "Audit gateway retries");
  expect(textarea().value).toBe("Audit gateway retries");

  // Close and reopen: draft persists.
  await act(async () => { useNewThreadDialogStore.getState().closeDialog(); });
  await settle();
  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(true);

  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-slot="new-thread-trigger"]')!.click();
  });
  await settle();
  expect(textarea().value).toBe("Audit gateway retries");

  // Submitting creates the thread, closes the dialog, and navigates to it.
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Start thread"]')!.click();
  });
  await settle();
  expect(sent).toStrictEqual(["Audit gateway retries"]);
  expect(currentPath).toBe("/threads/thr_new");
  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(true);
});

test("ThreadsListPage header exposes + New thread and opens NewThreadDialog", async () => {
  useManagerThreadsStore.setState({ loaded: true, archivedLoaded: true });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/threads"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <ThreadsListPage />
        <NewThreadDialog />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  const trigger = host.querySelector<HTMLButtonElement>('[data-slot="new-thread-trigger"]')!;
  expect(trigger.textContent).toContain("New thread");
  await act(async () => { trigger.click(); });
  await settle();
  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(false);
});

test("closing and reopening while create() is pending keeps the composer disabled and prevents duplicate threads", async () => {
  const resolvers: Array<(thread: { id: string }) => void> = [];
  const sent: string[] = [];
  useManagerThreadsStore.setState({
    loaded: true,
    archivedLoaded: true,
    create: ({ content }: { content?: string }) => {
      sent.push(content ?? "");
      return new Promise((resolve) => {
        resolvers.push(resolve as (thread: { id: string }) => void);
      }) as ReturnType<ReturnType<typeof useManagerThreadsStore.getState>["create"]>;
    }
  });

  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/agent"]}>
      <Spy />
      <Sidebar />
      <NewThreadDialog />
      <Routes>
        <Route path="/agent" element={<div>Agent</div>} />
        <Route path="/threads/:threadId" element={<div>Thread</div>} />
      </Routes>
    </MemoryRouter>
  );

  const plus = host.querySelector<HTMLButtonElement>('[data-slot="new-thread-trigger"]')!;
  await act(async () => { plus.click(); });
  await settle();

  await typeInto(document.querySelector<HTMLTextAreaElement>("#new-thread-composer")!, "Deploy gateway");
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Start thread"]')!.click();
  });
  await settle();
  expect(sent).toStrictEqual(["Deploy gateway"]);

  // Dismiss and reopen while create() is still in flight.
  await act(async () => { useNewThreadDialogStore.getState().closeDialog(); });
  await settle();
  await act(async () => { plus.click(); });
  await settle();

  const submitBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Start thread"]')!;
  expect(submitBtn.disabled).toBe(true);
  await act(async () => { submitBtn.click(); });
  await settle();
  expect(sent).toStrictEqual(["Deploy gateway"]);

  // Resolving the pending create closes the dialog, clears the draft, and navigates once.
  await act(async () => { resolvers[0]!({ id: "thr_once" }); });
  await settle();
  expect(currentPath).toBe("/threads/thr_once");
  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(true);

  // Reopening afterward starts with a clean draft and an enabled composer.
  await act(async () => { plus.click(); });
  await settle();
  expect(document.querySelector<HTMLTextAreaElement>("#new-thread-composer")!.value).toBe("");
  expect(document.querySelector<HTMLTextAreaElement>("#new-thread-composer")!.disabled).toBe(false);
});

test("dismissing the desktop dialog restores focus to the trigger button", async () => {
  useManagerThreadsStore.setState({ loaded: true, archivedLoaded: true });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/agent"]}>
      <Sidebar />
      <NewThreadDialog />
    </MemoryRouter>
  );

  const plus = host.querySelector<HTMLButtonElement>('[data-slot="new-thread-trigger"]')!;
  await act(async () => {
    plus.focus();
    plus.click();
  });
  await settle();
  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(false);

  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!.click();
  });
  await settle();
  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(true);
  expect(document.activeElement === plus).toBe(true);
});

test("Escape during IME composition does not dismiss NewThreadDialog", async () => {
  useManagerThreadsStore.setState({ loaded: true, archivedLoaded: true });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/agent"]}>
      <Sidebar />
      <NewThreadDialog />
    </MemoryRouter>
  );

  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-slot="new-thread-trigger"]')!.click();
  });
  await settle();

  const textarea = document.querySelector<HTMLTextAreaElement>("#new-thread-composer")!;
  await act(async () => {
    textarea.focus();
    textarea.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
    textarea.dispatchEvent(new window.KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      bubbles: true,
      cancelable: true
    }));
  });
  await settle();
  expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(false);
});

test("dismissing NewThreadDialog opened from the mobile drawer restores focus to Open navigation", async () => {
  const prevMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 767px"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia;
  try {
    useManagerThreadsStore.setState({ loaded: true, archivedLoaded: true });
    const { host } = await mountAsync(
      <MemoryRouter initialEntries={["/agent"]}>
        <MobileNav />
        <NewThreadDialog />
      </MemoryRouter>
    );

    const openNav = host.querySelector<HTMLButtonElement>('button[aria-label="Open navigation"]')!;
    await act(async () => {
      openNav.focus();
      openNav.click();
    });
    await settle();

    const drawerPlus = document.querySelector<HTMLButtonElement>('[data-slot="new-thread-trigger"]')!;
    await act(async () => { drawerPlus.click(); });
    await settle();
    expect(document.querySelector('[data-slot="new-thread-dialog"]') === null).toBe(false);

    // Even after the mobile drawer finishes its exit animation, focus stays in the
    // New thread composer rather than being stolen back to Open navigation.
    const sheetContent = document.querySelector('[data-slot="sheet-content"]');
    if (sheetContent) {
      await act(async () => {
        sheetContent.dispatchEvent(new window.Event("animationend", { bubbles: true }));
      });
      await settle();
    }
    const composer = document.querySelector<HTMLTextAreaElement>("#new-thread-composer")!;
    expect(document.activeElement === composer).toBe(true);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-slot="new-thread-dialog"] button[aria-label="Close"]')!.click();
    });
    await settle();
    expect(document.activeElement === openNav).toBe(true);
  } finally {
    window.matchMedia = prevMatchMedia;
  }
});

test("reopening while an image-only thread create is pending keeps Remove image disabled", async () => {
  const dom = window as unknown as { File: typeof File; FileReader: typeof FileReader; Event: typeof Event };
  const prevFileReader = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
  Object.defineProperty(globalThis, "FileReader", { value: dom.FileReader, configurable: true, writable: true });
  onCleanup(() => {
    if (prevFileReader) Object.defineProperty(globalThis, "FileReader", prevFileReader);
    else delete (globalThis as { FileReader?: unknown }).FileReader;
  });

  let rejectCreate: ((err: Error) => void) | null = null;
  useManagerThreadsStore.setState({
    loaded: true,
    archivedLoaded: true,
    create: () => new Promise((_, reject) => {
      rejectCreate = reject;
    }) as ReturnType<ReturnType<typeof useManagerThreadsStore.getState>["create"]>
  });

  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/agent"]}>
      <Sidebar />
      <NewThreadDialog />
    </MemoryRouter>
  );

  const plus = host.querySelector<HTMLButtonElement>('[data-slot="new-thread-trigger"]')!;
  await act(async () => { plus.click(); });
  await settle();

  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new window.File([new Uint8Array([137, 80, 78, 71])], "diagram.png", { type: "image/png" });
  Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
  await act(async () => {
    fileInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await settleUntil(() => document.querySelector('[aria-label="Remove image"]') !== null, "attachment thumbnail");

  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Start thread"]')!.click();
  });
  await settle();

  // Close and reopen while create() is pending.
  await act(async () => { useNewThreadDialogStore.getState().closeDialog(); });
  await settle();
  await act(async () => { plus.click(); });
  await settle();

  const removeBtn = document.querySelector<HTMLElement>('[aria-label="Remove image"]')!;
  expect(removeBtn.getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    removeBtn.click();
    removeBtn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await settle();
  expect(document.querySelector('[aria-label="Remove image"]') === null).toBe(false);

  // If create() fails, the image is still attached and Start thread re-enables for retry.
  await act(async () => { rejectCreate!(new Error("network failed")); });
  await settle();
  expect(document.querySelector('[aria-label="Remove image"]') === null).toBe(false);
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Start thread"]')!.disabled).toBe(false);
});

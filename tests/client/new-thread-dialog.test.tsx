import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { Sidebar } from "@/shell/Sidebar";
import { MobileNav } from "@/shell/MobileNav";
import { NewThreadDialog } from "@/routes/threads/NewThreadDialog";
import { NEW_THREAD_DRAFT_KEY, useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { forgetDraft } from "@/routes/window/chat/composer-hooks";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle, typeInto } from "../helpers/mount.js";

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

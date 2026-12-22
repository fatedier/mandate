import { afterEach, expect, spyOn, test } from "bun:test";
import { act, lazy } from "react";
import { LazyBoundary } from "@/components/LazyBoundary";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settleUntil } from "../helpers/mount.js";

afterEach(() => { runCleanups(); });

test("LazyBoundary overlay portals a Radix dialog over the shell, closes cleanly, and restores opener focus", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  const opener = document.createElement("button");
  opener.textContent = "Open modal";
  document.body.appendChild(opener);
  opener.focus();
  try {
    const Broken = lazy(() => Promise.reject(new Error("Chunk missing")));
    let dismissed = 0;
    const { host, rerender } = await mountAsync(
      <LazyBoundary overlay resetKey="/canvas/c1" onReload={() => {}} onDismiss={() => { dismissed += 1; }}>
        <Broken />
      </LazyBoundary>
    );
    await settleUntil(() => document.querySelector('[role="dialog"][data-slot="lazy-error"]') !== null, "overlay dialog shown");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][data-slot="lazy-error"]')!;
    // Portaled outside the host container so it stacks above existing Radix sheets/dialogs.
    expect(host.contains(dialog)).toBe(false);
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Reload", "Close"]);
    await act(async () => { buttons[1]!.click(); });
    // A second dismiss (e.g. Escape before popstate settles) is ignored for the same entry.
    await act(async () => {
      dialog.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(dismissed).toBe(1);
    // Unmounting the overlay route restores focus to the element that opened it.
    await act(async () => { rerender(<div />); });
    await settleUntil(() => document.activeElement === opener, "opener focus restored");
    expect(document.activeElement === opener).toBe(true);
  } finally {
    opener.remove();
    errSpy.mockRestore();
  }
});

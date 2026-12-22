import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
});

function renderTooltip(delayDuration = 0) {
  const { host } = mount(
    <TooltipProvider delayDuration={delayDuration}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button type="button" aria-label="Tasks">T</button>
        </TooltipTrigger>
        <TooltipContent side="right">Tasks</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
  return host.querySelector<HTMLButtonElement>('button[aria-label="Tasks"]')!;
}

function tooltipOpen(): boolean {
  return document.body.querySelector('[data-slot="tooltip-content"]') !== null;
}

test("touch tap sequence (pointerdown -> pointerup -> focus -> click) never flashes a tooltip", () => {
  const btn = renderTooltip(0);

  act(() => {
    btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
    btn.focus();
  });
  expect(tooltipOpen()).toBe(false);

  // Synthetic mouse pointermove right after a touch tap also stays suppressed.
  act(() => {
    btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
  });
  expect(tooltipOpen()).toBe(false);
});

test("Escape or typing does not cause restored focus to flash a tooltip", () => {
  const btn = renderTooltip(0);

  act(() => {
    btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
    btn.blur();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    btn.focus();
  });
  expect(tooltipOpen()).toBe(false);
});

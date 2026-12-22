import { expect, test } from "bun:test";
import { act, useState } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { mountAsync, settle } from "../helpers/mount.js";

function Menu() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Refresh</DropdownMenuItem>
        <DropdownMenuItem>Rename</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const key = (el: Element, name: string) => act(async () => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
});
const menuOpen = () => document.querySelector('[role="menu"]') !== null;
async function openFromKeyboard() {
  const { host } = await mountAsync(<Menu />);
  const trigger = host.querySelector("button")!;
  trigger.focus();
  await key(trigger, "Enter");
  await settle();
  expect(menuOpen()).toBe(true);
  return trigger;
}

test("after a menu closed from the keyboard, the next one opened and dismissed with the pointer leaves focus off its button", async () => {
  const trigger = await openFromKeyboard();
  await key(document.activeElement ?? document.body, "Escape");
  await settle();
  expect(document.activeElement === trigger).toBe(true);
  await act(async () => { trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); });
  await settle();
  expect(menuOpen()).toBe(true);
  // Outside the menu: it closes, with no key pressed in it this time.
  await act(async () => { document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); });
  await settle();
  expect(menuOpen()).toBe(false);
  expect(document.activeElement === trigger).toBe(false);
});

const touchEvent = (type: string, init: PointerEventInit = {}) =>
  new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "touch", clientX: 20, clientY: 20, ...init });

test("touch pointerdown alone or a touch scroll gesture never opens the menu", async () => {
  const { host } = await mountAsync(<Menu />);
  const trigger = host.querySelector("button")!;

  // Initial finger contact on a trigger must not pop the menu open before scroll detection.
  await act(async () => { trigger.dispatchEvent(touchEvent("pointerdown")); });
  await settle();
  expect(menuOpen()).toBe(false);

  // Native scroll cancels the pointer; even a stray click afterward must stay closed.
  await act(async () => {
    trigger.dispatchEvent(touchEvent("pointercancel"));
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
  expect(menuOpen()).toBe(false);

  // Dragging past the tap slop (> 10px) cancels the pending tap even if click still fires.
  await act(async () => {
    trigger.dispatchEvent(touchEvent("pointerdown", { clientX: 20, clientY: 100 }));
    trigger.dispatchEvent(touchEvent("pointermove", { clientX: 20, clientY: 80 }));
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
  expect(menuOpen()).toBe(false);
});

test("a confirmed touch tap opens both uncontrolled and controlled asChild menus, without double-toggling mouse clicks", async () => {
  function ControlledMenu({ modal = true, stopClick = false }: { modal?: boolean; stopClick?: boolean }) {
    const [open, setOpen] = useState(false);
    return (
      <DropdownMenu open={open} onOpenChange={setOpen} modal={modal}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            onClick={stopClick ? (event) => event.stopPropagation() : undefined}
          >
            More actions
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Bookmark reply</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  // Controlled asChild trigger with stopPropagation (like reply/duty overflow buttons):
  const controlled = await mountAsync(<ControlledMenu modal={false} stopClick />);
  const trigger = controlled.host.querySelector("button")!;
  await act(async () => {
    trigger.dispatchEvent(touchEvent("pointerdown"));
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
  expect(menuOpen()).toBe(true);

  // Second touch tap toggles a non-modal menu closed cleanly.
  await act(async () => {
    trigger.dispatchEvent(touchEvent("pointerdown"));
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
  expect(menuOpen()).toBe(false);
  controlled.unmount();

  // Mouse pointerdown + click still opens once (no double toggle).
  const uncontrolled = await mountAsync(<Menu />);
  const mouseTrigger = uncontrolled.host.querySelector("button")!;
  await act(async () => {
    mouseTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
    mouseTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
  expect(menuOpen()).toBe(true);
});

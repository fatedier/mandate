import { afterEach, expect, test } from "bun:test";
import { act, useRef, useState } from "react";
import { useAnsweringAbove } from "@/routes/window/chat/useAnsweringAbove";
import { runCleanups } from "../helpers/cleanup.js";
import { mount, settle, type Mounted } from "../helpers/mount.js";

// On a touch screen the composer steps aside while a field above it is typed
// in (a question's answer). It is folded while that field has the focus; a
// tap that began then keeps it as it is until the tap's click has run, so
// nothing moves under the finger, and then it is decided again.

afterEach(() => runCleanups());

function Probe() {
  const region = useRef<HTMLDivElement>(null);
  const answering = useAnsweringAbove(region, true);
  const [folded, setFolded] = useState(false);
  return (
    <div>
      <div ref={region} data-testid="region">
        {folded
          ? <button type="button" data-testid="reminder">1 question</button>
          : <input data-testid="field" />}
        <button type="button" data-testid="send">Send</button>
        <button type="button" data-testid="hide" onClick={() => { setFolded(true); }}>Hide the question</button>
        <p data-testid="text">Which day?</p>
      </div>
      <textarea data-testid="composer" />
      <p data-testid="state">{answering ? "answering" : "idle"}</p>
    </div>
  );
}

const el = <T extends HTMLElement>(view: Mounted, id: string) => view.host.querySelector<T>(`[data-testid="${id}"]`)!;
const state = (view: Mounted) => el(view, "state").textContent;
const fire = (target: HTMLElement, type: string) => act(() => { target.dispatchEvent(new CustomEvent(type, { bubbles: true })); });

// The fold's own update lands after the click has run: the field is taken
// away with the focus still on it, and no focus event follows.
test("a fold that takes the typed-in field away brings the composer back", async () => {
  const view = mount(<Probe />);
  act(() => el(view, "field").focus());
  fire(el(view, "hide"), "pointerdown");
  fire(el(view, "hide"), "pointerup");
  fire(el(view, "hide"), "click");
  await settle(50);
  expect(el(view, "reminder")).toBeTruthy();
  expect(state(view)).toBe("idle");
});

function Toggle({ active }: { active: boolean }) {
  const region = useRef<HTMLDivElement>(null);
  const answering = useAnsweringAbove(region, active);
  return (
    <div>
      <div ref={region}><input data-testid="field" /></div>
      <p data-testid="state">{answering ? "answering" : "idle"}</p>
    </div>
  );
}

// The question goes while its field had the focus, and a new one comes later:
// the composer is not left folded for a field nobody is typing in.
test("with nothing above the composer it ends, and a new field above starts idle", () => {
  const view = mount(<Toggle active />);
  act(() => el(view, "field").focus());
  expect(state(view)).toBe("answering");
  view.rerender(<Toggle active={false} />);
  expect(state(view)).toBe("idle");
  act(() => el(view, "field").blur());
  view.rerender(<Toggle active />);
  expect(state(view)).toBe("idle");
});

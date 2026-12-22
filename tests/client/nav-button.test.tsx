import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { NavButton } from "../../src/client/components/NavButton";
import { mount } from "../helpers/mount";

function Where() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <div data-where>{pathname}{search}</div>
      <button type="button" data-back onClick={() => void navigate(-1)}>Back</button>
    </div>
  );
}

describe("NavButton", () => {
  const originalOpen = window.open;
  afterEach(() => {
    window.open = originalOpen;
  });

  test("opens a new tab on Cmd/Ctrl-click, Shift-click, and middle-click without navigating in place", () => {
    const opened: Array<[string | URL | undefined, string | undefined, string | undefined]> = [];
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      opened.push([url, target, features]);
      return null;
    }) as typeof window.open;

    const view = mount(
      <MemoryRouter initialEntries={["/agent"]}>
        <NavButton to="/threads/thr_2">Open thread</NavButton>
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    );

    const btn = view.host.querySelector("button[data-nav-to]")!;
    act(() => {
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true }));
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, shiftKey: true }));
      btn.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    });

    expect(opened).toEqual([
      ["/threads/thr_2", "_blank", "noopener"],
      ["/threads/thr_2", "_blank", "noopener"],
      ["/threads/thr_2", "_blank", "noopener"]
    ]);
    expect(view.host.querySelector("[data-where]")?.textContent).toBe("/agent");
  });

});

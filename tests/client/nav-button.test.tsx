import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { NavButton } from "../../src/client/components/NavButton";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../src/client/components/ui/dropdown-menu";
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

  test("navigates on plain click without rendering an anchor href", () => {
    const view = mount(
      <MemoryRouter initialEntries={["/agent"]}>
        <NavButton to="/threads/thr_1">Open thread</NavButton>
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    );

    const btn = view.host.querySelector("button");
    expect(btn !== null).toBe(true);
    expect(btn?.getAttribute("data-nav-to")).toBe("/threads/thr_1");
    expect(view.host.querySelectorAll("a").length).toBe(0);

    act(() => {
      btn!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(view.host.querySelector("[data-where]")?.textContent).toBe("/threads/thr_1");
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

  test("replaces history when clicking a NavButton that targets the current URL", () => {
    const view = mount(
      <MemoryRouter initialEntries={["/notes"]}>
        <NavButton to="/tasks">Tasks</NavButton>
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    );

    const tasksBtn = view.host.querySelector("button[data-nav-to]")!;
    act(() => {
      tasksBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(view.host.querySelector("[data-where]")?.textContent).toBe("/tasks");

    // Clicking the already-active route replaces instead of pushing a duplicate entry.
    act(() => {
      tasksBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    act(() => {
      view.host.querySelector<HTMLButtonElement>("[data-back]")!.click();
    });
    expect(view.host.querySelector("[data-where]")?.textContent).toBe("/notes");
  });

  test("respects event.preventDefault() from a caller onClick handler", () => {
    let customHandled = 0;
    const view = mount(
      <MemoryRouter initialEntries={["/tasks"]}>
        <NavButton to="/threads/thr_3" onClick={(e) => { e.preventDefault(); customHandled += 1; }}>
          Custom thread
        </NavButton>
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    );

    act(() => {
      view.host.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(customHandled).toBe(1);
    expect(view.host.querySelector("[data-where]")?.textContent).toBe("/tasks");
  });

  test("matchRoute mirrors NavLink active class and aria-current with end support", () => {
    const view = mount(
      <MemoryRouter initialEntries={["/threads/thr_abc"]}>
        <NavButton to="/threads" matchRoute end data-all>All threads</NavButton>
        <NavButton to="/threads/thr_abc" matchRoute data-item>Thread ABC</NavButton>
      </MemoryRouter>
    );

    const all = view.host.querySelector("[data-all]")!;
    const item = view.host.querySelector("[data-item]")!;
    expect(all.classList.contains("active")).toBe(false);
    expect(all.getAttribute("aria-current")).toBeNull();
    expect(item.classList.contains("active")).toBe(true);
    expect(item.getAttribute("aria-current")).toBe("page");
  });

  test("preserves new-tab gestures when composed inside DropdownMenuItem asChild", () => {
    const opened: Array<[string | URL | undefined, string | undefined, string | undefined]> = [];
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      opened.push([url, target, features]);
      return null;
    }) as typeof window.open;

    const view = mount(
      <MemoryRouter initialEntries={["/canvas/cnv_1"]}>
        <DropdownMenu open>
          <DropdownMenuTrigger asChild>
            <button type="button">Menu</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem asChild>
              <NavButton to="/threads/thr_1?worker=wkr_1&tab=canvases" className="w-full">
                Open worker
              </NavButton>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    );

    const item = document.querySelector<HTMLButtonElement>('[role="menuitem"][data-nav-to]')!;
    expect(item.getAttribute("data-nav-to")).toBe("/threads/thr_1?worker=wkr_1&tab=canvases");

    act(() => {
      item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true }));
      item.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(opened).toEqual([
      ["/threads/thr_1?worker=wkr_1&tab=canvases", "_blank", "noopener"],
      ["/threads/thr_1?worker=wkr_1&tab=canvases", "_blank", "noopener"]
    ]);
    expect(view.host.querySelector("[data-where]")?.textContent).toBe("/canvas/cnv_1");

    act(() => {
      item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(view.host.querySelector("[data-where]")?.textContent).toBe("/threads/thr_1?worker=wkr_1&tab=canvases");
  });
});

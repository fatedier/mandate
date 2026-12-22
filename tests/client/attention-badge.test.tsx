import { expect, test } from "bun:test";
import { AttentionBadge } from "@/shell/AttentionBadge";
import { mount, type Mounted } from "../helpers/mount.js";

let view: Mounted | null = null;

function badge(urgent: boolean, count = 3, failed = false): HTMLElement {
  view = mount(<AttentionBadge count={count} urgent={urgent} failed={failed} />);
  return view.host.querySelector<HTMLElement>('[role="img"]')!;
}

test("past 99 the digits stop at 99+, and the name keeps the real count", () => {
  expect(badge(true, 99).textContent).toBe("99");
  view!.unmount();
  const el = badge(true, 150);
  expect(el.textContent).toBe("99+");
  expect(el.getAttribute("aria-label")).toBe("150 items need you");
});

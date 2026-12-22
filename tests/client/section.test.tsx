import { expect, test } from "bun:test";
import { MemoryRouter } from "react-router";
import { Section } from "@/components/Section";
import { mount, type Mounted } from "../helpers/mount.js";

let view: Mounted | null = null;
function render(node: React.ReactNode) {
  view = mount(<MemoryRouter>{node}</MemoryRouter>);
  return view.host;
}

// A section whose tab already names it draws no header line (the
// worker page's Plan tab opened on a "Plan" heading).
test("a section with no title and nothing trailing has no header line", () => {
  const host = render(<Section aria-label="Plan"><div>BODY</div></Section>);
  expect(host.querySelector('[data-slot="section-header"]') === null).toBe(true);
  expect(host.querySelector("section")!.getAttribute("aria-label")).toBe("Plan");
  expect(host.querySelector('[data-slot="section-panel"]')!.textContent).toBe("BODY");
});

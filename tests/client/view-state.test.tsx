import { expect, test } from "bun:test";
import { MemoryRouter } from "react-router";
import { BackLink, StateMessage } from "@/components/ViewState";
import { mount } from "../helpers/mount.js";

test("StateMessage: title, sentence, detail and one action, frameless and not red", () => {
  const { host } = mount(
    <MemoryRouter>
      <StateMessage title="Canvas not found" detail="request failed (404)" action={<BackLink to="/home">Back to Home</BackLink>} heading="h1">
        It was deleted, or the link is wrong.
      </StateMessage>
    </MemoryRouter>
  );
  const box = host.querySelector('[data-slot="state-message"]')!;
  expect(box.querySelector("h1")!.textContent).toBe("Canvas not found");
  expect([...box.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["It was deleted, or the link is wrong.", "request failed (404)"]);
  expect(box.querySelector("button[data-nav-to]")!.getAttribute("data-nav-to")).toBe("/home");
  expect(box.querySelector("button[data-nav-to]")!.textContent).toBe("Back to Home");
  // No frame, no red: nothing here asks to be dealt with beyond the action.
  expect(box.className).not.toMatch(/\bborder\b|destructive|red/);
  expect(box.innerHTML).not.toMatch(/destructive|text-destructive/);
});

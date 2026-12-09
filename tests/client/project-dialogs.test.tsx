import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { NewProjectDialog } from "@/routes/projects/NewProjectDialog";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, typeInto } from "../helpers/mount.js";

// New project was a dialog with bare inputs (Adopt, now gone, was the other): focused, they
// drew the browser's own thick outline (black, white in the dark theme) where
// every other field draws the app's ring. They use the setup
// pages' TextInput, and the name still takes focus when the dialog opens.
const inputs = () => [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input')];
const ringed = (input: HTMLInputElement) => {
  const tokens = input.className.split(/\s+/);
  return ["outline-none", "focus:ring-[3px]", "focus:ring-ring/20", "focus:border-ring"].every((t) => tokens.includes(t));
};

test("New project's fields draw the app's focus ring, and the name takes focus", async () => {
  mockFetch(() => Response.json({}));
  const { host } = await mountAsync(<MemoryRouter><NewProjectDialog /></MemoryRouter>);
  await act(async () => { host.querySelector("button")!.click(); });
  await settle();
  expect(inputs()).toHaveLength(2);
  expect(inputs().every(ringed)).toBe(true);
  expect(document.activeElement === inputs()[0]!).toBe(true);
});

test("New project trims inputs, rejects whitespace-only values, and submits on form submit", async () => {
  const bodies: unknown[] = [];
  mockFetch((call) => {
    bodies.push(JSON.parse(String(call.init?.body ?? "{}")));
    return Response.json({ project: { id: "p1", name: "My App", slug: "my-app", workingDir: "/tmp/app" } });
  });
  const { host } = await mountAsync(<MemoryRouter><NewProjectDialog /></MemoryRouter>);
  await act(async () => { host.querySelector("button")!.click(); });
  await settle();

  const [nameInput, dirInput] = inputs();
  const createBtn = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Create")!;
  await typeInto(nameInput!, "   ");
  await typeInto(dirInput!, "   ");
  expect(createBtn().disabled).toBe(true);

  await typeInto(nameInput!, "  My App  ");
  await typeInto(dirInput!, "  /tmp/app  ");
  expect(createBtn().disabled).toBe(false);

  const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
  await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
  expect(bodies).toEqual([{ name: "My App", workingDir: "/tmp/app" }]);
});

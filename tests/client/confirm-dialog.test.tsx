import { expect, test } from "bun:test";
import { act } from "react";
import { ConfirmHost } from "@/components/ConfirmDialog";
import { confirmAction } from "@/components/confirm-action";
import { mountAsync, settle } from "../helpers/mount.js";

const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-confirm-dialog] button")].find((b) => b.textContent === label)!;

// Radix alone gave focus back to the confirm button the dialog autofocuses,
// gone by then: focus fell to the page after every question.
test("a question asked from a plain button gives focus back to that button", async () => {
  const { host } = await mountAsync(<><button type="button" onClick={() => void confirmAction({ title: "Sure?", confirmLabel: "Delete" })}>Ask</button><ConfirmHost /></>);
  const ask = host.querySelector("button")!;
  ask.focus();
  await act(async () => { ask.click(); });
  await act(async () => { button("Cancel").click(); });
  await settle();
  expect(document.activeElement === ask).toBe(true);
});

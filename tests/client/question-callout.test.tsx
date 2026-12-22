import { expect, test } from "bun:test";
import { act } from "react";
import { QuestionCallout } from "@/components/QuestionCallout";
import { mount, typeInto } from "../helpers/mount.js";

// The question on a worker's card: one line, with a reply sent to the worker
// from where the card is. The same component as the block above a composer.

const QUESTION = "May I run the full build in a loop to catch the flaky test?";
const click = async (el: Element | null | undefined) => { await act(async () => { (el as HTMLElement).click(); await Promise.resolve(); }); };
const button = (host: HTMLElement, name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name) ?? null;
const reply = (host: HTMLElement) => host.querySelector("textarea");
const type = (host: HTMLElement, text: string) => typeInto(reply(host)!, text);
test("a new question on the same card is not marked as replied to", async () => {
  const view = mount(<QuestionCallout question={QUESTION} onSend={() => {}} />);
  await click(button(view.host, "Reply ↵"));
  await type(view.host, "Yes.");
  await click(button(view.host, "Send"));
  expect(view.host.textContent).toContain("sent — agent resuming");
  view.rerender(<QuestionCallout question="And on the release branch too?" onSend={() => {}} />);
  expect(view.host.textContent).toBe("And on the release branch too?Reply ↵");
});

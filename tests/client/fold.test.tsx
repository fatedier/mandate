import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { Fold } from "@/components/Fold";
import { runCleanups } from "../helpers/cleanup.js";
import { fireAnimation as fire, foldsCloseAnimated } from "../helpers/motion.js";
import { mount } from "../helpers/mount.js";

/** A fold's content grows in and out (Radix Collapsible, the fold keyframes
 *  on its measured height) instead of popping. */

afterEach(runCleanups);

const content = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-slot="fold"]');
/** Shut: the fold is hidden and holds nothing (Radix keeps its empty box). */
const shut = (host: HTMLElement) => { const el = content(host); return el === null || (el.hidden && el.childElementCount === 0); };

const settle = () => act(async () => { await Promise.resolve(); });
/** A few animation frames. */
const frames = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

test("an open cancelled on its way (less motion asked for meanwhile) stops following its content", async () => {
  const view = (open: boolean) => <Fold open={open}><p>Loading…</p></Fold>;
  const { host, rerender } = mount(view(false));
  rerender(view(true));
  const el = content(host)!;
  let full = 40;
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => full });
  fire(el, "animationstart", "fold-open");
  fire(el, "animationcancel", "fold-open");
  full = 320;
  await frames();
  expect(el.style.getPropertyValue("--fold-height")).toBe("");
});

test("while its close animation runs, its content stays and it has not yet shut", async () => {
  const closed: string[] = [];
  foldsCloseAnimated();
  const view = (open: boolean) => <Fold open={open} onClosed={() => closed.push("shut")}><p>steps</p></Fold>;
  const { host, rerender } = mount(view(true));
  rerender(view(false));
  await settle();
  expect([closed.length, content(host)!.textContent]).toStrictEqual([0, "steps"]);
  fire(content(host)!, "animationend", "fold-close");
  await settle();
  expect([closed, shut(host)]).toStrictEqual([["shut"], true]);
});

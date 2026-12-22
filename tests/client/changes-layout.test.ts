import { expect, test } from "bun:test";
import { changesLayout } from "@/routes/window/changes/changes-layout";

// Widths measured on the Changes tab itself: a phone,
// the thread page's worker panel at a 1440 half split, the worker page at 1440,
// and a wide monitor with the worker maximized.
const measured: Array<{ name: string; width: number; phone: boolean; layout: { drillIn: boolean; split: boolean } }> = [
  { name: "a phone drills in: the list, then one file, unified", width: 358, phone: true, layout: { drillIn: true, split: false } },
  // Beside the 240px list the diff had 322px: 16 characters a side, split.
  { name: "the worker panel at a half split drills in too, though it is not a phone", width: 571, phone: false, layout: { drillIn: true, split: false } },
  // Split gave 60 characters a side there; unified gives the whole box.
  { name: "the worker page at 1440 keeps the list beside a unified diff", width: 1150, phone: false, layout: { drillIn: false, split: false } },
  { name: "split only once each side holds 80 columns", width: 1700, phone: false, layout: { drillIn: false, split: true } },
  // A phone turned sideways past the list-and-diff threshold.
  { name: "a measured width decides, not the device", width: 900, phone: true, layout: { drillIn: false, split: false } }
];

test.each(measured)("$name", ({ width, phone, layout }) => {
  expect(changesLayout(width, phone)).toEqual(layout);
});

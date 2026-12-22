import { expect, test } from "bun:test";
import { sheetStep, type SheetStepFacts } from "@/routes/threads/sheet-back-step";

// On a phone the worker sheet is a step in the history, so Back
// closes it before it leaves the thread. One reconciler keeps the sheet (the
// store) and its step (a marked history entry) together; these are its rules.

const facts = (over: Partial<SheetStepFacts>): SheetStepFacts =>
  ({ open: false, marked: false, key: "k1", step: null, covered: false, phone: true, ...over });

test("arriving on a step from somewhere else reopens the sheet on a phone, and unmarks the entry on a wide screen", () => {
  expect(sheetStep(facts({ open: false, marked: true, key: "k2", step: null, phone: true }))).toEqual({ do: "reopen", step: "k2" });
  expect(sheetStep(facts({ open: false, marked: true, key: "k2", step: null, phone: false }))).toEqual({ do: "strip", step: null });
  // A step left by an entry this page no longer stands on is not this one.
  expect(sheetStep(facts({ open: false, marked: true, key: "k9", step: "k2", phone: true }))).toEqual({ do: "reopen", step: "k9" });
});

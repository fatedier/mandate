import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { newFiguresPart } from "../src/server/modules/activity/figures-part.js";
import { newLedgerPart } from "../src/server/modules/activity/ledger-part.js";
import { encodeSlice, keepSlices, type SliceRow } from "../src/server/modules/activity/slice-store.js";
import { freshLedgerDb } from "./helpers/ledger-seed.js";

// A slice's facts are kept as a row and read back whole: what merges from
// the rows read back is what merged from the parts they were made from.

const row = (start: string, builtSeq: number, inputs = "inputs-a"): SliceRow =>
  encodeSlice(start, { figures: newFiguresPart(), ledger: newLedgerPart() }, builtSeq, inputs);
const keptRows = (db: Database) =>
  (db.prepare("select start, built_seq, inputs from activity_slices order by start").all() as Array<{ start: string; built_seq: number; inputs: string }>).map((r) => `${r.start}@${r.built_seq}:${r.inputs}`);

test("slices before the horizon go, and a change before it raises the floor", () => {
  const { db } = freshLedgerDb();
  keepSlices(db, [row("2026-03-01T00", 5), row("2026-03-04T05", 5)], "0000");
  db.prepare("update activity_rollup_state set seq = 40, floor = 12").run();
  db.prepare("insert into activity_slice_changes (start, seq) values ('2026-03-01T00', 31), ('2026-03-02T00', 8), ('2026-03-04T05', 39)").run();
  keepSlices(db, [row("2026-03-04T06", 40)], "2026-03-03T00");
  expect(keptRows(db)).toEqual(["2026-03-04T05@5:inputs-a", "2026-03-04T06@40:inputs-a"]);
  // The newest change that left with them is what nothing built before it can be trusted against.
  expect(db.prepare("select seq, floor from activity_rollup_state").get()).toEqual({ seq: 40, floor: 31 });
  expect((db.prepare("select start from activity_slice_changes order by start").all() as Array<{ start: string }>).map((r) => r.start)).toEqual(["2026-03-04T05"]);
  // A slice before the horizon is not kept.
  keepSlices(db, [row("2026-03-02T23", 41)], "2026-03-03T00");
  expect(keptRows(db).some((r) => r.startsWith("2026-03-02"))).toBe(false);
  // A floor already higher stays.
  db.prepare("update activity_rollup_state set floor = 99").run();
  db.prepare("insert into activity_slice_changes (start, seq) values ('2026-03-02T00', 50)").run();
  keepSlices(db, [], "2026-03-03T00");
  expect(db.prepare("select floor from activity_rollup_state").get()).toEqual({ floor: 99 });
});

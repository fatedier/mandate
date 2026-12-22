import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { newFiguresPart } from "../src/server/modules/activity/figures-part.js";
import { newLedgerPart } from "../src/server/modules/activity/ledger-part.js";
import { SliceKeeper } from "../src/server/modules/activity/slice-keeper.js";
import { encodeSlice, type SliceRow } from "../src/server/modules/activity/slice-store.js";
import { sliceOf } from "../src/server/modules/activity/slice-schema.js";
import { freshLedgerDb } from "./helpers/ledger-seed.js";

// The slices an answer worked out are kept after it is sent, by the server's
// own connection, a few at a time between other work.

const HOUR = 3_600_000;
/** The last `count` whole hours before this one, empty. */
const rows = (count: number, builtSeq = 1): SliceRow[] => Array.from({ length: count }, (_, i) =>
  encodeSlice(sliceOf(new Date(Date.now() - (count - i) * HOUR).toISOString()), { figures: newFiguresPart(), ledger: newLedgerPart() }, builtSeq, "inputs-a"));
const kept = (db: Database) => (db.prepare("select count(*) n from activity_slices").get() as { n: number }).n;
const state = (db: Database) => db.prepare("select seq, floor from activity_rollup_state where id = 1").get() as { seq: number; floor: number };

test("turned off, it keeps nothing more and nothing kept before is trusted", async () => {
  const { db } = freshLedgerDb();
  db.prepare("update activity_rollup_state set seq = 7, floor = 2").run();
  const logged: string[] = [];
  const keeper = new SliceKeeper(db, { log: (message) => logged.push(message) });
  keeper.keep(rows(3, 7));
  await keeper.idle();
  expect([keeper.enabled, kept(db)]).toEqual([true, 3]);
  keeper.off("the answers differ at ledger.tokens");
  expect(keeper.enabled).toBe(false);
  // The counter moves on and the floor with it: every row kept so far is below it.
  expect(state(db)).toEqual({ seq: 8, floor: 8 });
  keeper.keep(rows(4, 8));
  await keeper.idle();
  expect(kept(db)).toBe(3);
  // Said once, however often it is turned off.
  keeper.off("again");
  expect(logged.length).toBe(1);
  expect(logged[0]).toContain("the answers differ at ledger.tokens");
  expect(state(db)).toEqual({ seq: 8, floor: 8 });
});

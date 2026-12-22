import { beforeEach, expect, test } from "bun:test";
import { useInterruptedWakesStore } from "@/store/interrupted-wakes";
import { onCleanup } from "../helpers/cleanup";

// A turn a person stopped did not finish, and its last line says so. The page
// hears of a stop as it happens: Stop marks the turn, and the turn's end event
// decides, since a turn Stop was pressed on can have ended by itself first.

beforeEach(() => {
  useInterruptedWakesStore.setState({ ids: new Set() });
  onCleanup(() => useInterruptedWakesStore.setState({ ids: new Set() }));
});

test("the set is the same one while nothing changes, so nothing reading it is drawn again", () => {
  const { stopping, ended } = useInterruptedWakesStore.getState();
  stopping("w1");
  const before = useInterruptedWakesStore.getState().ids;
  stopping("w1");
  ended("w1", "canceled");
  ended("w2", "finished");
  expect(useInterruptedWakesStore.getState().ids).toBe(before);
  // And a change makes a new one: the old set is not written into.
  ended("w2", "canceled");
  expect(useInterruptedWakesStore.getState().ids).not.toBe(before);
  expect([...before]).toEqual(["w1"]);
});

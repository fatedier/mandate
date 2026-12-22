import { expect, test } from "bun:test";
import { countText } from "../src/client/routes/projects/project-overview.js";
// One project's share of what the client holds: its threads, its open
// tasks, its workers, as its page lists them.

test("counts read in the singular at one", () => {
  expect(countText(1, "thread", "threads")).toBe("1 thread");
  expect(countText(0, "thread", "threads")).toBe("0 threads");
  expect(countText(5, "thread", "threads")).toBe("5 threads");
});

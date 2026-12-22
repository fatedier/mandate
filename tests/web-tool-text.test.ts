import { expect, test } from "bun:test";
import {
  formatSearchText, parseSearchText
} from "../src/shared/web-tool-text.js";

const ID = "0123456789abcdef";

test("no results and no answer reads as the nothing-found line, without markers", () => {
  expect(formatSearchText({ results: [], backend: "Exa", ms: 5, id: ID })).toBe("The search found nothing for this query.");
  expect(formatSearchText({ answer: "  ", results: [], backend: "Exa", ms: 5, id: ID })).toBe("The search found nothing for this query.");
  expect(parseSearchText("The search found nothing for this query.")).toBe("nothing");
});

// A model search can answer and name no pages (its provider gives no
// citations): the answer is what it found, not nothing.
test("an answer with no pages is kept: the answer alone between the markers, then who found it", () => {
  const answer = "Python 3.15.0 is the latest.\n\n1. Its release page.\n2. The changelog.";
  const text = formatSearchText({ answer, results: [], backend: "Model search · p/m1", ms: 4500, id: ID });
  expect(text).toBe([
    `<<<WEB_TEXT id="${ID}">>>`, "Answer: Python 3.15.0 is the latest.", "", "1. Its release page.", "2. The changelog.",
    `<<<END_WEB_TEXT id="${ID}">>>`, "Found by Model search · p/m1 in 4.5 s."
  ].join("\n"));
  expect(parseSearchText(text)).toEqual({ answer, results: [], backend: "Model search · p/m1", seconds: "4.5" });
  // An answer whose last lines read as a numbered list of results is read
  // back as the answer: its list markers are escaped, which Markdown shows the same.
  const steps = formatSearchText({ answer: "Steps:\n\n1. Boil water.\n   Wait a minute.", results: [], backend: "Exa", ms: 1, id: ID });
  expect(steps.split("\n").slice(1, -2)).toEqual(["Answer: Steps:", "", "1\\. Boil water.", "   Wait a minute."]);
  expect(parseSearchText(steps)).toEqual({ answer: "Steps:\n\n1\\. Boil water.\n   Wait a minute.", results: [], backend: "Exa", seconds: "0.0" });
  // A long one is cut to the cap, as beside results.
  const long = formatSearchText({ answer: "a".repeat(50_000), results: [], backend: "Exa", ms: 1, id: ID });
  expect(long.length).toBeLessThanOrEqual(19_500);
  expect((parseSearchText(long) as { answer: string }).answer.endsWith("…")).toBe(true);
});

test("a long date and site with no excerpt still read back", () => {
  const text = formatSearchText({ results: [{ title: "T", url: "https://t.test", excerpt: "", published: "p".repeat(300), site: "s".repeat(300) }], backend: "Exa", ms: 1, id: ID });
  expect(parseSearchText(text)).toMatchObject({ results: [{ title: "T", url: "https://t.test" }] });
});
